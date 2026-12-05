use anyhow::{Context, Result};
use clap::Parser;
use ntrace::{
    control::{self, Outcome, Request},
    error_code, install_signals, interrupted, log, trace,
    wire::*,
};
use std::io::ErrorKind;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Parser)]
#[command(about = "NTrace local trace collector")]
struct Args {
    #[arg(long, default_value = "/run/ntrace")]
    runtime: PathBuf,
    #[arg(long, default_value = "/var/lib/ntrace")]
    store: PathBuf,
    #[arg(long, default_value = "/proc")]
    host_proc: PathBuf,
}

fn main() -> Result<()> {
    let args = Args::parse();
    install_signals()?;
    control::private_dir(&args.runtime)?;
    control::private_dir(&args.store)?;
    let root = PathBuf::from(TRACEFS);
    let _lock = trace::lock(&PathBuf::from("/run/ntrace-host.lock"))?;
    trace::recover(&root, true)?;
    let socket = args.runtime.join("control.sock");
    control::stale_socket(&socket)?;
    let listener = UnixListener::bind(&socket)?;
    listener.set_nonblocking(true)?;
    log("daemon", "-", "listen", "ok", Instant::now(), "OK");
    let result = listen(&listener, &args, &root);
    std::fs::remove_file(&socket).context("remove control socket")?;
    result
}

fn listen(listener: &UnixListener, args: &Args, root: &std::path::Path) -> Result<()> {
    while !interrupted() {
        match listener.accept() {
            Ok((mut stream, _)) => {
                if let Err(error) = serve(&mut stream, args, root) {
                    log(
                        "control",
                        "-",
                        "request",
                        "failed",
                        Instant::now(),
                        error_code(&error),
                    );
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(25))
            }
            Err(error) => return Err(error).context("accept control connection"),
        }
    }
    Ok(())
}

fn serve(stream: &mut UnixStream, args: &Args, root: &std::path::Path) -> Result<()> {
    control::peer_is_owner(stream)?;
    timeouts(stream, IO_TIMEOUT)?;
    let outcome = match receive::<Request>(&mut Deadline::new(stream, IO_TIMEOUT))
        .and_then(|request| control::handle(request, &args.store, root, &args.host_proc, stream))
    {
        Ok(outcome) => outcome,
        Err(error) => Outcome {
            status: "failed".into(),
            code: error_code(&error).into(),
            message: format!("{error:#}"),
            directory: PathBuf::new(),
        },
    };
    send(stream, &outcome)
}
