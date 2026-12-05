pub mod analysis;
pub mod clock;
pub mod control;
pub mod identity;
mod qemu;
pub mod trace;
pub mod wire;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

pub fn install_signals() -> anyhow::Result<()> {
    ctrlc::set_handler(|| INTERRUPTED.store(true, Ordering::Relaxed))?;
    Ok(())
}

pub fn interrupted() -> bool {
    INTERRUPTED.load(Ordering::Relaxed)
}

pub fn log(operation: &str, id: &str, stage: &str, outcome: &str, since: Instant, code: &str) {
    eprintln!(
        "{}",
        serde_json::json!({
            "operation": operation, "operation_id": id, "stage": stage,
            "outcome": outcome, "elapsed_ms": since.elapsed().as_millis(), "code": code
        })
    );
}

pub fn error_code(error: &anyhow::Error) -> &'static str {
    if error.is::<identity::BuildMismatch>() {
        return "BUILD_ID_MISMATCH";
    }
    if let Some(error) = error.downcast_ref::<std::io::Error>() {
        return match error.kind() {
            std::io::ErrorKind::PermissionDenied => "PERMISSION_DENIED",
            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => "TIMED_OUT",
            std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset => "TRANSPORT_DISCONNECTED",
            std::io::ErrorKind::NotFound => "RESOURCE_UNAVAILABLE",
            _ => "IO_ERROR",
        };
    }
    "VALIDATION_FAILED"
}
