use anyhow::{Context, Result, ensure};
use clap::Parser;
use ntrace::{clock, error_code, identity, install_signals, interrupted, log, trace, wire::*};
use std::io::ErrorKind;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Parser)]
#[command(about = "NTrace guest collector for trusted Firecracker hosts")]
struct Args {
    #[arg(long, default_value_t = PORT)]
    port: u32,
}

struct Session {
    id: String,
    instance: trace::Instance,
    lease: Duration,
    state: State,
}

#[derive(PartialEq, Eq)]
enum State {
    Prepared,
    Recording,
    Frozen,
}

fn main() -> Result<()> {
    let args = Args::parse();
    install_signals()?;
    let root = PathBuf::from(TRACEFS);
    let _lock = trace::lock(&PathBuf::from("/run/ntrace-agent.lock"))?;
    trace::recover(&root, false)?;
    let listener = Vsock::listen(args.port)?;
    log("guest_agent", "-", "listen", "ok", Instant::now(), "OK");
    while !interrupted() {
        match listener.accept() {
            Ok(mut stream) => serve(&mut stream, &root),
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == ErrorKind::WouldBlock) =>
            {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(error) => log(
                "guest_agent",
                "-",
                "accept",
                "failed",
                Instant::now(),
                error_code(&error),
            ),
        }
    }
    Ok(())
}

fn serve(stream: &mut UnixStream, root: &std::path::Path) {
    let since = Instant::now();
    let mut session = None;
    let result = exchange(stream, root, &mut session);
    let cleanup = session
        .as_mut()
        .map(|session| session.instance.cleanup())
        .transpose();
    let id = session
        .as_ref()
        .map_or("-", |session: &Session| session.id.as_str());
    for (stage, error) in [("protocol", result.err()), ("cleanup", cleanup.err())] {
        if let Some(error) = error {
            let code = error_code(&error);
            log("guest_capture", id, stage, "failed", since, code);
            let _ = send(
                stream,
                &Reply::Error {
                    code: code.into(),
                    message: format!("{error:#}"),
                },
            );
        }
    }
}

fn exchange(
    stream: &mut UnixStream,
    root: &std::path::Path,
    session: &mut Option<Session>,
) -> Result<()> {
    hello(stream)?;
    while !interrupted() {
        let limit = session
            .as_ref()
            .filter(|session| session.state == State::Recording)
            .map_or(IO_TIMEOUT, |session| session.lease);
        let command = receive(&mut Deadline::new(stream, limit))?;
        match command {
            Command::Prepare {
                id,
                mode,
                device,
                seconds,
            } => {
                ensure!(session.is_none(), "Guest capture already exists");
                *session = Some(prepare(root, id, mode, device, seconds)?);
                send(stream, &Reply::Ready)?;
            }
            Command::Close => {
                if let Some(session) = session {
                    session.instance.cleanup()?;
                }
                return send(stream, &Reply::Closed);
            }
            command => dispatch(
                stream,
                command,
                session.as_mut().context("Guest capture is not prepared")?,
            )?,
        }
    }
    anyhow::bail!("Guest agent is stopping")
}

fn hello(stream: &mut UnixStream) -> Result<()> {
    ensure!(
        matches!(
            receive(&mut Deadline::new(stream, IO_TIMEOUT))?,
            Command::Hello { version: VERSION }
        ),
        "unsupported protocol version"
    );
    send(
        stream,
        &Reply::Hello {
            version: VERSION,
            boot_id: std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?
                .trim()
                .to_owned(),
            build_id: identity::kernel_build_id()?,
            devices: vec![Device::VirtioBlk, Device::VirtioFs],
        },
    )
}

fn prepare(
    root: &std::path::Path,
    id: String,
    mode: Mode,
    device: Device,
    seconds: u64,
) -> Result<Session> {
    ensure!(
        (1..=MAX_DURATION).contains(&seconds),
        "invalid Guest capture duration"
    );
    let instance = trace::Instance::guest(root, &id, mode, device)?;
    Ok(Session {
        id,
        instance,
        lease: Duration::from_secs(seconds + 2),
        state: State::Prepared,
    })
}

fn dispatch(stream: &mut UnixStream, command: Command, session: &mut Session) -> Result<()> {
    match command {
        Command::Sync if session.state != State::Recording => {
            let received = clock::now()?;
            send(
                stream,
                &Reply::Clock {
                    received,
                    sent: clock::now()?,
                },
            )
        }
        Command::Start if session.state == State::Prepared => {
            timeouts(stream, session.lease)?;
            let timestamp = session.instance.start()?;
            session.state = State::Recording;
            send(stream, &Reply::Started { timestamp })
        }
        Command::Stop if session.state == State::Recording => {
            let timestamp = session.instance.freeze()?;
            session.state = State::Frozen;
            timeouts(stream, IO_TIMEOUT)?;
            send(stream, &Reply::Frozen { timestamp })
        }
        Command::Fetch if session.state == State::Frozen => fetch(stream, session),
        _ => anyhow::bail!("command is invalid in the current Guest capture state"),
    }
}

fn fetch(stream: &mut UnixStream, session: &mut Session) -> Result<()> {
    let snapshot = session.instance.snapshot()?;
    send(
        stream,
        &Reply::Artifact {
            truncated: snapshot.truncated,
        },
    )?;
    let mut writer = Deadline::new(stream, IO_TIMEOUT);
    write_frame(&mut writer, &snapshot.trace, TRACE_LIMIT)?;
    write_frame(&mut writer, &snapshot.stats, STATS_LIMIT)
}
