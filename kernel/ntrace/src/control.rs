use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::{fs::OpenOptionsExt, net::UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::{analysis, clock, error_code, identity, interrupted, log, trace, wire::*};

#[derive(Clone, Debug, Serialize, Deserialize, clap::Args)]
pub struct Target {
    #[arg(long)]
    pub pid: u32,
    #[arg(long)]
    pub vsock: Option<PathBuf>,
    #[arg(long, value_enum, default_value = "firecracker")]
    #[serde(default)]
    pub vmm: Vmm,
    #[arg(long, requires = "guest_cid")]
    pub qmp: Option<PathBuf>,
    #[arg(long, requires = "qmp")]
    pub guest_cid: Option<u32>,
    #[arg(long, default_value_t = PORT)]
    pub port: u32,
    #[arg(long)]
    pub vmm_build_id: String,
    #[arg(long)]
    pub guest_build_id: String,
    #[arg(long, value_enum, default_value = "standard")]
    pub mode: Mode,
    #[arg(long, value_enum, default_value = "virtio-blk")]
    #[serde(default)]
    pub device: Device,
    #[arg(long, requires = "backend_build_id")]
    pub backend_pid: Option<u32>,
    #[arg(long, requires = "backend_pid")]
    pub backend_build_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Request {
    pub version: u16,
    pub target: Target,
    pub seconds: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Outcome {
    pub status: String,
    pub code: String,
    pub message: String,
    pub directory: PathBuf,
}

#[derive(Serialize)]
struct Identity<'a> {
    vmm: &'a identity::Process,
    vmm_kind: Vmm,
    vmm_build_id: String,
    guest_build_id: String,
    vm_instance_id: String,
    guest_boot_id: String,
    backend: Option<(&'a identity::Process, &'a str)>,
}

struct Guest {
    stream: UnixStream,
    boot_id: String,
    build_id: String,
}

fn answer(stream: &mut UnixStream, command: Command) -> Result<Reply> {
    send(stream, &command)?;
    match receive(&mut Deadline::new(stream, IO_TIMEOUT))? {
        Reply::Error { code, message } => bail!("Guest {code}: {message}"),
        reply => Ok(reply),
    }
}

fn guest_stream(target: &Target, peer_pid: u32) -> Result<UnixStream> {
    match (
        target.vmm,
        target.vsock.as_deref(),
        target.qmp.as_deref(),
        target.guest_cid,
    ) {
        (Vmm::Firecracker, Some(vsock), None, None) => firecracker(vsock, target.port, peer_pid),
        (Vmm::Qemu, None, Some(qmp), Some(cid)) => {
            crate::qemu::verify_cid(qmp, peer_pid, cid)?;
            connect_vsock(cid, target.port)
        }
        (Vmm::Firecracker, _, _, _) => bail!("Firecracker requires --vsock"),
        (Vmm::Qemu, _, _, _) => bail!("QEMU requires --qmp and --guest-cid"),
    }
}

impl Guest {
    fn connect(target: &Target, peer_pid: u32) -> Result<Self> {
        identity::validate_id(&target.guest_build_id)?;
        let mut stream = guest_stream(target, peer_pid)?;
        let Reply::Hello {
            version: VERSION,
            boot_id,
            build_id,
            devices,
        } = answer(&mut stream, Command::Hello { version: VERSION })?
        else {
            bail!("invalid Guest HELLO response");
        };
        ensure!(
            target.device == Device::VirtioBlk || devices.contains(&target.device),
            "Guest Agent does not support the requested device profile"
        );
        uuid::Uuid::parse_str(&boot_id).context("invalid Guest boot ID")?;
        identity::verify_build_id("Guest kernel", &target.guest_build_id, &build_id)?;
        Ok(Self {
            stream,
            boot_id,
            build_id,
        })
    }

    fn prepare(&mut self, id: &str, target: &Target, seconds: u64) -> Result<()> {
        ensure!(
            matches!(
                answer(
                    &mut self.stream,
                    Command::Prepare {
                        id: id.to_owned(),
                        mode: target.mode,
                        device: target.device,
                        seconds
                    }
                )?,
                Reply::Ready
            ),
            "Guest did not prepare capture"
        );
        Ok(())
    }

    fn sync(&mut self) -> Result<Vec<clock::Sample>> {
        (0..7).map(|_| self.sample()).collect()
    }

    fn sample(&mut self) -> Result<clock::Sample> {
        let host_send = clock::now()?;
        let Reply::Clock {
            received: guest_recv,
            sent: guest_send,
        } = answer(&mut self.stream, Command::Sync)?
        else {
            bail!("invalid Guest clock reply");
        };
        Ok(clock::Sample {
            host_send,
            guest_recv,
            guest_send,
            host_recv: clock::now()?,
        })
    }

    fn start(&mut self) -> Result<u64> {
        let Reply::Started { timestamp } = answer(&mut self.stream, Command::Start)? else {
            bail!("Guest did not start recording");
        };
        Ok(timestamp)
    }

    fn freeze(&mut self) -> Result<u64> {
        let Reply::Frozen { timestamp } = answer(&mut self.stream, Command::Stop)? else {
            bail!("Guest did not freeze recording");
        };
        Ok(timestamp)
    }

    fn snapshot(&mut self, run: &Run) -> Result<bool> {
        let Reply::Artifact { truncated } = answer(&mut self.stream, Command::Fetch)? else {
            bail!("Guest did not return a trace artifact");
        };
        let bytes = read_frame(&mut Deadline::new(&self.stream, IO_TIMEOUT), TRACE_LIMIT)?;
        run.raw("guest.trace", &bytes)?;
        let stats = read_frame(&mut Deadline::new(&self.stream, IO_TIMEOUT), STATS_LIMIT)?;
        run.raw("guest.stats", &stats)?;
        Ok(truncated)
    }

    fn close(&mut self) -> Result<()> {
        ensure!(
            matches!(answer(&mut self.stream, Command::Close)?, Reply::Closed),
            "Guest cleanup was not acknowledged"
        );
        Ok(())
    }
}

struct Run {
    id: String,
    directory: PathBuf,
    since: Instant,
}

impl Run {
    fn new(store: &Path) -> Result<Self> {
        let id = uuid::Uuid::new_v4().to_string();
        let directory = store.join(&id);
        fs::create_dir(&directory)?;
        fs::create_dir(directory.join("raw"))?;
        Ok(Self {
            id,
            directory,
            since: Instant::now(),
        })
    }

    fn step<T>(&self, stage: &str, function: impl FnOnce() -> Result<T>) -> Result<T> {
        let since = Instant::now();
        let result = function();
        if let Err(error) = &result {
            log(
                "cross_capture",
                &self.id,
                stage,
                "failed",
                since,
                error_code(error),
            );
        } else {
            log("cross_capture", &self.id, stage, "ok", since, "OK");
        }
        result.with_context(|| format!("{stage} failed"))
    }

    fn raw(&self, name: &str, bytes: &[u8]) -> Result<()> {
        write_new(&self.directory.join("raw").join(name), bytes)
    }

    fn json(&self, name: &str, value: &impl Serialize) -> Result<()> {
        write_new(
            &self.directory.join(name),
            &serde_json::to_vec_pretty(value)?,
        )
    }

    fn finish(self, state: Result<Option<String>>) -> Result<Outcome> {
        let (status, code, message) = match state {
            Ok(None) => ("completed", "OK", "采集完成".to_owned()),
            Ok(Some(reason)) => ("partial", "CAPTURE_INCOMPLETE", reason),
            Err(error) => ("failed", error_code(&error), format!("{error:#}")),
        };
        let outcome = Outcome {
            status: status.into(),
            code: code.into(),
            message,
            directory: self.directory.clone(),
        };
        self.json("outcome.json", &outcome)?;
        log(
            "cross_capture",
            &self.id,
            "finish",
            status,
            self.since,
            code,
        );
        Ok(outcome)
    }
}

pub fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

pub fn handle(
    request: Request,
    store: &Path,
    root: &Path,
    proc_root: &Path,
    client: &UnixStream,
) -> Result<Outcome> {
    ensure!(request.version == VERSION, "unsupported control version");
    let seconds = request.seconds.unwrap_or(1);
    ensure!(
        (1..=MAX_DURATION).contains(&seconds),
        "duration must be between 1 and {MAX_DURATION} seconds"
    );
    let run = Run::new(store)?;
    run.json(
        "manifest.json",
        &serde_json::json!({
            "schema_version": VERSION, "session_id": run.id, "target": request.target,
            "operation": if request.seconds.is_some() { "cross" } else { "doctor" },
            "seconds": seconds, "clock": "mono", "device": request.target.device
        }),
    )?;
    let state = execute(&run, &request, root, proc_root, seconds, client);
    run.finish(state)
}

fn execute(
    run: &Run,
    request: &Request,
    root: &Path,
    proc_root: &Path,
    seconds: u64,
    client: &UnixStream,
) -> Result<Option<String>> {
    let target = &request.target;
    ensure!(
        target.vmm != Vmm::Qemu || target.device == Device::VirtioFs,
        "QEMU cross supports the virtio-fs profile"
    );
    let backend = run.step("backend_identity", || backend(proc_root, target))?;
    let process = run.step("host_identity", || {
        identity::Process::read(proc_root, target.pid)
    })?;
    let executable = run.step("vmm_probe_resolve", || {
        let set = if target.device == Device::VirtioFs {
            identity::ProbeSet::IdentityOnly
        } else {
            identity::ProbeSet::Block(target.mode)
        };
        identity::Executable::open(proc_root, target.pid, &target.vmm_build_id, set)
    })?;
    let mut guest = run.step("guest_connect", || Guest::connect(target, process.peer_pid))?;
    let mut processes = vec![&process];
    if let Some((backend, _)) = &backend {
        processes.push(backend);
    }
    let host_probes = backend.as_ref().map_or(&executable, |(_, exe)| exe);
    let mut host = run.step("host_prepare", || {
        trace::Instance::host(root, &run.id, &processes, host_probes, target.device)
    })?;
    let threads = processes
        .iter()
        .flat_map(|process| process.threads.iter().copied())
        .collect::<Vec<_>>();
    let state = run
        .step("guest_prepare", || guest.prepare(&run.id, target, seconds))
        .and_then(|()| {
            record_identity(
                run,
                &process,
                &executable,
                &guest,
                backend.as_ref(),
                target.vmm,
            )?;
            process.verify(proc_root)?;
            if request.seconds.is_none() {
                return Ok(None);
            }
            record(
                run,
                Recording {
                    mode: target.mode,
                    device: target.device,
                    seconds,
                },
                client,
                &host,
                &mut guest,
                &threads,
                || {
                    process.verify(proc_root)?;
                    executable.verify(proc_root, process.pid)?;
                    if let Some((process, executable)) = &backend {
                        process.verify(proc_root)?;
                        executable.verify(proc_root, process.pid)?;
                    }
                    Ok(())
                },
            )
        });
    let guest_cleanup = run.step("guest_cleanup", || guest.close());
    let host_cleanup = run.step("host_cleanup", || host.cleanup());
    resolve_outcome(state, guest_cleanup, host_cleanup)
}

fn backend(
    proc_root: &Path,
    target: &Target,
) -> Result<Option<(identity::Process, identity::Executable)>> {
    match (
        target.device,
        target.backend_pid,
        target.backend_build_id.as_deref(),
    ) {
        (Device::VirtioBlk, None, None) => Ok(None),
        (Device::VirtioFs, Some(pid), Some(build_id)) => {
            ensure!(
                target.mode == Mode::Standard,
                "virtio-fs uses its dedicated tracing profile"
            );
            ensure!(
                pid != target.pid,
                "virtiofsd and VMM must have distinct PIDs"
            );
            let process = identity::Process::read(proc_root, pid)?;
            let executable = identity::Executable::open(
                proc_root,
                pid,
                build_id,
                identity::ProbeSet::VirtiofsBackend,
            )?;
            Ok(Some((process, executable)))
        }
        _ => bail!("virtio-fs requires a virtiofsd PID and build ID"),
    }
}

fn record_identity(
    run: &Run,
    process: &identity::Process,
    executable: &identity::Executable,
    guest: &Guest,
    backend: Option<&(identity::Process, identity::Executable)>,
    vmm_kind: Vmm,
) -> Result<()> {
    let vm_instance_id = format!("{}:{}:{}", process.pid, process.start_ticks, guest.boot_id);
    run.json(
        "resources.json",
        &Identity {
            vm_instance_id,
            vmm: process,
            vmm_kind,
            vmm_build_id: executable.build_id.clone(),
            guest_build_id: guest.build_id.clone(),
            guest_boot_id: guest.boot_id.clone(),
            backend: backend.map(|(process, executable)| (process, executable.build_id.as_str())),
        },
    )
}

fn resolve_outcome(
    state: Result<Option<String>>,
    guest: Result<()>,
    host: Result<()>,
) -> Result<Option<String>> {
    if guest.is_ok() && host.is_ok() {
        return state;
    }
    let mut reasons = Vec::new();
    if let Err(error) = guest {
        reasons.push(format!("{error:#}"));
    }
    if let Err(error) = host {
        reasons.push(format!("{error:#}"));
    }
    match state {
        Ok(reason) => Ok(Some(
            reason
                .into_iter()
                .chain(reasons)
                .collect::<Vec<_>>()
                .join("; "),
        )),
        Err(error) => Err(error.context(reasons.join("; "))),
    }
}

struct Window {
    host_start: u64,
    guest_start: Result<u64>,
    host_stop: Result<u64>,
    guest_stop: Result<u64>,
    wait: Result<()>,
}

fn window(
    run: &Run,
    host: &trace::Instance,
    guest: &mut Guest,
    seconds: u64,
    client: &UnixStream,
) -> Result<Window> {
    let host_start = run.step("host_start", || host.start())?;
    let guest_start = run.step("guest_start", || guest.start());
    let (wait, guest_stop) = if let Ok(guest_started) = guest_start {
        run.json(
            "recording.json",
            &serde_json::json!({
                "host_start_ns": host_start, "guest_start_ns": guest_started
            }),
        )?;
        (
            run.step("recording", || wait(client, seconds)),
            run.step("guest_freeze", || guest.freeze()),
        )
    } else {
        (
            Ok(()),
            Err(anyhow::anyhow!("Guest start was not acknowledged")),
        )
    };
    let host_stop = run.step("host_freeze", || host.freeze());
    Ok(Window {
        host_start,
        guest_start,
        host_stop,
        guest_stop,
        wait,
    })
}

struct Recording {
    mode: Mode,
    device: Device,
    seconds: u64,
}

fn record(
    run: &Run,
    capture: Recording,
    client: &UnixStream,
    host: &trace::Instance,
    guest: &mut Guest,
    threads: &[(u32, u64)],
    verify: impl FnOnce() -> Result<()>,
) -> Result<Option<String>> {
    let before = run.step("clock_before", || guest.sync())?;
    run.json("clock-before.json", &before)?;
    let window = window(run, host, guest, capture.seconds, client)?;
    let host_data = run.step("host_collect", || collect_host(run, host));
    let after = run.step("clock_after", || guest.sync());
    let guest_data = if window.guest_stop.is_ok() {
        run.step("guest_fetch", || guest.snapshot(run))
    } else {
        Err(anyhow::anyhow!("Guest freeze was not acknowledged"))
    };
    let identity = run.step("identity_recheck", verify);
    let clocks = save_clocks(run, &before, &after)?;
    let failures = capture_failures(run, &window, &host_data, &guest_data, &identity, &clocks)?;
    let summary = run.step("analyze", || {
        analysis::analyze(
            &run.directory,
            capture.mode,
            capture.device,
            clocks.as_ref().ok(),
            &failures,
            threads,
        )
    })?;
    Ok((!summary.reasons.is_empty()).then(|| summary.reasons.join("; ")))
}

fn save_clocks(
    run: &Run,
    before: &[clock::Sample],
    after: &Result<Vec<clock::Sample>>,
) -> Result<Result<clock::Mapping>> {
    let mapping = match after {
        Ok(after) => {
            run.json("clock-after.json", after)?;
            run.step("clock_calibrate", || clock::calibrate(before, after))
        }
        Err(error) => Err(anyhow::anyhow!("missing final clock samples: {error:#}")),
    };
    run.json(
        "clocks.json",
        &match &mapping {
            Ok(mapping) => serde_json::json!({ "mapping": mapping }),
            Err(error) => serde_json::json!({ "error": format!("{error:#}") }),
        },
    )?;
    Ok(mapping)
}

fn capture_failures(
    run: &Run,
    window: &Window,
    host: &Result<bool>,
    guest: &Result<bool>,
    identity: &Result<()>,
    clock: &Result<clock::Mapping>,
) -> Result<Vec<String>> {
    run.json("window.json", &serde_json::json!({
        "host_start_ns": window.host_start, "guest_start_ns": window.guest_start.as_ref().ok(),
        "host_stop_ns": window.host_stop.as_ref().ok(), "guest_stop_ns": window.guest_stop.as_ref().ok()
    }))?;
    let mut reasons = Vec::new();
    for error in [
        window.wait.as_ref().err(),
        window.guest_start.as_ref().err(),
        window.host_stop.as_ref().err(),
        window.guest_stop.as_ref().err(),
        host.as_ref().err(),
        guest.as_ref().err(),
        identity.as_ref().err(),
        clock.as_ref().err(),
    ]
    .into_iter()
    .flatten()
    {
        reasons.push(format!("{error:#}"));
    }
    if matches!(host, Ok(true)) || matches!(guest, Ok(true)) {
        reasons.push("raw trace or buffer stats exceed artifact size limit".into());
    }
    Ok(reasons)
}

fn collect_host(run: &Run, host: &trace::Instance) -> Result<bool> {
    let snapshot = host.snapshot()?;
    run.raw("host.trace", &snapshot.trace)?;
    run.raw("host.stats", &snapshot.stats)?;
    Ok(snapshot.truncated)
}

fn wait(client: &UnixStream, seconds: u64) -> Result<()> {
    let until = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < until {
        ensure!(!interrupted(), "capture interrupted");
        let mut fd = libc::pollfd {
            fd: client.as_raw_fd(),
            events: libc::POLLIN | libc::POLLRDHUP,
            revents: 0,
        };
        let timeout = until
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, 100) as i32;
        // SAFETY: fd is initialized, and poll receives exactly one element.
        let ready = unsafe { libc::poll(&mut fd, 1, timeout) };
        if ready < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return Err(io::Error::last_os_error()).context("wait on control connection");
        }
        ensure!(
            ready <= 0,
            "control client disconnected or sent unexpected data"
        );
    }
    Ok(())
}

pub fn private_dir(path: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(path)?;
            // SAFETY: geteuid has no preconditions.
            ensure!(
                meta.is_dir()
                    && meta.mode() & 0o077 == 0
                    && meta.uid() == unsafe { libc::geteuid() },
                "directory {} must be private and owned by ntraced",
                path.display()
            );
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

pub fn peer_is_owner(stream: &UnixStream) -> Result<()> {
    // SAFETY: geteuid has no preconditions.
    ensure!(
        peer(stream)?.uid == unsafe { libc::geteuid() },
        "control peer must match ntraced owner"
    );
    Ok(())
}

pub fn stale_socket(path: &Path) -> Result<()> {
    use std::os::unix::fs::FileTypeExt;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.file_type().is_socket(),
                "control path already exists and is not a socket"
            );
            fs::remove_file(path)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}
