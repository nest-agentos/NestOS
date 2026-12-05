use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand};
use ntrace::{
    control::{Outcome, Request, Target, write_new},
    wire::*,
};
use std::io::{self, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

#[derive(Parser)]
#[command(about = "Capture Guest, KVM and Firecracker evidence")]
struct Args {
    #[arg(long, global = true, default_value = "/run/ntrace/control.sock")]
    control: PathBuf,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Validate Guest identity, VMM symbols, tracepoint and uprobe attachment.
    Doctor {
        #[command(flatten)]
        target: Target,
    },
    /// Collect a bounded cross-layer virtio-blk trace.
    Cross {
        #[command(flatten)]
        target: Target,
        #[arg(long, default_value = "15s", value_parser = parse_duration)]
        duration: u64,
        #[arg(long, default_value = "virtio-blk", value_parser = ["virtio-blk"])]
        device: String,
        #[arg(long, default_value = "buffered", value_parser = ["buffered"])]
        capture: String,
    },
    /// Verify or copy the Perfetto-format timeline from a recorded session.
    Export {
        session: PathBuf,
        #[arg(long, default_value = "perfetto", value_parser = ["perfetto"])]
        format: String,
        #[arg(long)]
        output: Option<PathBuf>,
    },
}

fn parse_duration(text: &str) -> Result<u64> {
    let value = text.strip_suffix('s').unwrap_or(text).parse()?;
    ensure!(
        (1..=MAX_DURATION).contains(&value),
        "duration must be between 1 and {MAX_DURATION} seconds"
    );
    Ok(value)
}

fn main() -> ExitCode {
    match dispatch(Args::parse()) {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("{error:#}");
            ExitCode::from(1)
        }
    }
}

fn dispatch(args: Args) -> Result<u8> {
    match args.command {
        Commands::Doctor { target } => call(&args.control, target, None),
        Commands::Cross {
            target, duration, ..
        } => call(&args.control, target, Some(duration)),
        Commands::Export {
            session, output, ..
        } => {
            let timeline = session.join("timeline.perfetto.json");
            if let Some(output) = output {
                write_new(&output, &std::fs::read(timeline)?)?;
            } else {
                io::copy(
                    &mut std::fs::File::open(timeline)?,
                    &mut io::stdout().lock(),
                )?;
            }
            Ok(0)
        }
    }
}

fn call(socket: &Path, target: Target, seconds: Option<u64>) -> Result<u8> {
    let mut stream = UnixStream::connect(socket).context("connect to ntraced control socket")?;
    timeouts(&stream, Duration::from_secs(MAX_DURATION + 120))?;
    send(
        &mut stream,
        &Request {
            version: VERSION,
            target,
            seconds,
        },
    )?;
    let outcome: Outcome = receive(&mut stream)?;
    serde_json::to_writer_pretty(io::stdout().lock(), &outcome)?;
    io::stdout().lock().write_all(b"\n")?;
    Ok(match (outcome.status.as_str(), outcome.code.as_str()) {
        ("completed", _) => 0,
        ("partial", _) => 7,
        (_, "BUILD_ID_MISMATCH") => 5,
        (_, "PERMISSION_DENIED") => 10,
        _ => 1,
    })
}
