use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

pub const VERSION: u16 = 1;
pub const PORT: u32 = 19090;
pub const CONTROL_LIMIT: usize = 16 * 1024;
pub const TRACE_LIMIT: usize = 32 * 1024 * 1024;
pub const STATS_LIMIT: usize = 1024 * 1024;
pub const IO_TIMEOUT: Duration = Duration::from_secs(5);
pub const TRACEFS: &str = "/sys/kernel/tracing";
pub const MAX_DURATION: u64 = 60;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Standard,
    Instrumented,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    Hello {
        version: u16,
    },
    Prepare {
        id: String,
        mode: Mode,
        seconds: u64,
    },
    Sync,
    Start,
    Stop,
    Fetch,
    Close,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Reply {
    Hello {
        version: u16,
        boot_id: String,
        build_id: String,
    },
    Ready,
    Clock {
        received: u64,
        sent: u64,
    },
    Started {
        timestamp: u64,
    },
    Frozen {
        timestamp: u64,
    },
    Artifact {
        truncated: bool,
    },
    Closed,
    Error {
        code: String,
        message: String,
    },
}

pub fn send<T: Serialize>(stream: &mut impl Write, value: &T) -> Result<()> {
    write_frame(stream, &serde_json::to_vec(value)?, CONTROL_LIMIT)
}

pub fn receive<T: DeserializeOwned>(stream: &mut impl Read) -> Result<T> {
    Ok(serde_json::from_slice(&read_frame(stream, CONTROL_LIMIT)?)?)
}

pub fn write_frame(stream: &mut impl Write, bytes: &[u8], limit: usize) -> Result<()> {
    ensure!(bytes.len() <= limit, "frame exceeds {limit} bytes");
    stream.write_all(&(u32::try_from(bytes.len())?).to_be_bytes())?;
    stream.write_all(bytes)?;
    Ok(())
}

pub fn read_frame(stream: &mut impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut header = [0; 4];
    stream.read_exact(&mut header)?;
    let length = u32::from_be_bytes(header) as usize;
    ensure!(length <= limit, "frame exceeds {limit} bytes");
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes)?;
    Ok(bytes)
}

pub fn timeouts(stream: &UnixStream, duration: Duration) -> Result<()> {
    stream.set_read_timeout(Some(duration))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    Ok(())
}

pub fn firecracker(socket: &Path, port: u32, expected_pid: u32) -> Result<UnixStream> {
    ensure!(port != 0, "invalid vsock port");
    let mut stream = UnixStream::connect(socket).context("connect Firecracker vsock UDS")?;
    ensure!(
        peer(&stream)?.pid == i32::try_from(expected_pid)?,
        "vsock UDS peer PID differs from target VMM"
    );
    timeouts(&stream, IO_TIMEOUT)?;
    writeln!(stream, "CONNECT {port}")?;
    let mut stream_reader = Deadline::new(&stream, IO_TIMEOUT);
    let mut line = Vec::new();
    while line.len() < 32 {
        let mut byte = [0];
        stream_reader
            .read_exact(&mut byte)
            .context("read Firecracker CONNECT reply")?;
        if byte[0] == b'\n' {
            let reply = std::str::from_utf8(&line)?;
            ensure!(
                reply
                    .strip_prefix("OK ")
                    .and_then(|port| port.parse::<u32>().ok())
                    .is_some_and(|port| port != 0),
                "Firecracker rejected vsock connection"
            );
            return Ok(stream);
        }
        line.push(byte[0]);
    }
    anyhow::bail!("oversized Firecracker CONNECT reply")
}

pub fn peer(stream: &UnixStream) -> std::io::Result<libc::ucred> {
    // SAFETY: cred and len are valid writable buffers for SO_PEERCRED.
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    cvt(unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &raw mut len,
        )
    })?;
    Ok(cred)
}

pub struct Deadline<'a> {
    stream: &'a UnixStream,
    until: Instant,
}

impl<'a> Deadline<'a> {
    pub fn new(stream: &'a UnixStream, timeout: Duration) -> Self {
        Self {
            stream,
            until: Instant::now() + timeout,
        }
    }

    fn remaining(&self) -> std::io::Result<Duration> {
        self.until
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::TimedOut))
    }
}

impl Read for Deadline<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(Some(self.remaining()?))?;
        self.stream.read(bytes)
    }
}

impl Write for Deadline<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.stream.set_write_timeout(Some(self.remaining()?))?;
        self.stream.write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

pub struct Vsock(OwnedFd);

impl Vsock {
    pub fn listen(port: u32) -> Result<Self> {
        ensure!(port != 0 && port != u32::MAX, "invalid vsock port");
        // SAFETY: the returned fd is transferred to OwnedFd exactly once.
        let fd = cvt(unsafe {
            libc::socket(
                libc::AF_VSOCK,
                libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
                0,
            )
        })?;
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        let mut addr: libc::sockaddr_vm = unsafe { std::mem::zeroed() };
        addr.svm_family = libc::AF_VSOCK as _;
        addr.svm_cid = libc::VMADDR_CID_ANY;
        addr.svm_port = port;
        // SAFETY: addr is initialized and its length matches the sockaddr_vm layout.
        cvt(unsafe {
            libc::bind(
                fd.as_raw_fd(),
                (&raw const addr).cast(),
                std::mem::size_of_val(&addr) as _,
            )
        })?;
        cvt(unsafe { libc::listen(fd.as_raw_fd(), 1) })?;
        Ok(Self(fd))
    }

    pub fn accept(&self) -> Result<UnixStream> {
        let mut addr: libc::sockaddr_vm = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of_val(&addr) as libc::socklen_t;
        // SAFETY: addr and len are writable for accept4. UnixStream owns the connected stream
        // here only for fd-based I/O and socket options, which also work with AF_VSOCK.
        let fd = cvt(unsafe {
            libc::accept4(
                self.0.as_raw_fd(),
                (&raw mut addr).cast(),
                &mut len,
                libc::SOCK_CLOEXEC,
            )
        })?;
        let stream = unsafe { UnixStream::from_raw_fd(fd) };
        ensure!(
            len as usize == std::mem::size_of_val(&addr) && addr.svm_cid == libc::VMADDR_CID_HOST,
            "guest agent accepts only the vsock host CID"
        );
        timeouts(&stream, IO_TIMEOUT)?;
        Ok(stream)
    }
}

fn cvt(result: libc::c_int) -> std::io::Result<libc::c_int> {
    if result < 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_frame_before_reading_payload() {
        assert!(read_frame(&mut &u32::MAX.to_be_bytes()[..], CONTROL_LIMIT).is_err());
    }

    #[test]
    fn frame_round_trip() {
        let mut bytes = Vec::new();
        send(&mut bytes, &Command::Hello { version: VERSION }).unwrap();
        assert!(matches!(
            receive(&mut &bytes[..]).unwrap(),
            Command::Hello { version: VERSION }
        ));
    }
}
