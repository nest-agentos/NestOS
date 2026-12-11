use anyhow::{Result, ensure};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::{UnixListener, UnixStream},
    sync::Semaphore,
    time::timeout,
};

pub async fn serve(path: &str, port: u32) -> Result<()> {
    ensure!(port >= 1024, "invalid guest port");
    let listener = systemd_listener()?;
    let connections = Arc::new(Semaphore::new(24));
    loop {
        let (client, _) = listener.accept().await?;
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let path = path.to_owned();
        tokio::spawn(async move {
            let _permit = permit;
            let started = std::time::Instant::now();
            let operation = uuid::Uuid::new_v4();
            let result = forward(client, &path, port).await;
            let code = if result.is_ok() {
                "OK"
            } else {
                "CODEMCP_TUNNEL_FAILED"
            };
            eprintln!(
                "operation=codemcp.tunnel stage=close operationId={operation} code={code} durationMs={}",
                started.elapsed().as_millis()
            );
        });
    }
}

fn systemd_listener() -> Result<UnixListener> {
    use std::os::fd::FromRawFd;
    ensure!(
        std::env::var("LISTEN_PID")?.parse::<u32>()? == std::process::id(),
        "invalid socket activation owner"
    );
    ensure!(
        std::env::var("LISTEN_FDS")? == "1",
        "exactly one activation socket required"
    );
    // systemd assigns the only inherited activation descriptor to fd 3.
    let listener = unsafe { std::os::unix::net::UnixListener::from_raw_fd(3) };
    listener.set_nonblocking(true)?;
    Ok(UnixListener::from_std(listener)?)
}

async fn forward(mut client: UnixStream, path: &str, port: u32) -> Result<()> {
    let mut guest = timeout(Duration::from_secs(5), connect(path, port)).await??;
    copy_bidirectional(&mut client, &mut guest).await?;
    Ok(())
}

async fn connect(path: &str, port: u32) -> Result<UnixStream> {
    let mut guest = UnixStream::connect(path).await?;
    guest
        .write_all(format!("CONNECT {port}\n").as_bytes())
        .await?;
    let mut reply = Vec::new();
    while reply.len() < 32 {
        let byte = guest.read_u8().await?;
        if byte == b'\n' {
            break;
        }
        reply.push(byte);
    }
    let port = std::str::from_utf8(&reply)?
        .strip_prefix("OK ")
        .and_then(|value| value.parse::<u32>().ok());
    ensure!(
        port.is_some() && reply.len() < 32,
        "invalid Firecracker vsock acknowledgement"
    );
    Ok(guest)
}
