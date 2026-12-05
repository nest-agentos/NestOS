use anyhow::{Context, Result, ensure};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

use crate::identity::{Executable, Process};
use crate::wire::{Device, Mode, STATS_LIMIT, TRACE_LIMIT};

const PREFIX: &str = "ntrace_";
const BUFFER_KIB: u64 = 8 * 1024;
const HOST: &[&str] = &["kvm/kvm_entry", "kvm/kvm_exit", "kvm/kvm_mmio"];
const VIRTIOFS_HOST: &[&str] = &["kvm/kvm_mmio", "kvm/kvm_fast_mmio"];
const GUEST: &[&str] = &["block/block_rq_issue", "block/block_rq_complete"];
const GUEST_RING: &[&str] = &[
    "ntrace/guest_submit",
    "ntrace/guest_complete",
    "ntrace/guest_reset",
];

pub struct Snapshot {
    pub trace: Vec<u8>,
    pub stats: Vec<u8>,
    pub truncated: bool,
}

pub struct Instance {
    root: PathBuf,
    path: Option<PathBuf>,
    group: String,
    probes: Vec<&'static str>,
}

impl Instance {
    fn new(root: &Path, id: &str) -> Result<Self> {
        let id = uuid::Uuid::parse_str(id).context("invalid trace session ID")?;
        let group = format!("{PREFIX}{}", id.simple());
        // New instances inherit a subset of trace options. Set the output ABI explicitly.
        let path = root.join("instances").join(&group);
        fs::create_dir(&path).context("create isolated tracefs instance")?;
        let instance = Self {
            path: Some(path),
            root: root.to_owned(),
            group,
            probes: Vec::new(),
        };
        instance.configure()?;
        Ok(instance)
    }

    fn configure(&self) -> Result<()> {
        self.set("tracing_on", "0")?;
        self.set("current_tracer", "nop")?;
        self.set("events/enable", "0")?;
        self.set("trace_clock", "mono")?;
        for option in ["context-info", "irq-info", "overwrite"] {
            self.set(&format!("options/{option}"), "1")?;
        }
        for option in ["latency-format", "record-tgid"] {
            self.set(&format!("options/{option}"), "0")?;
        }
        let count = fs::read_dir(self.path()?.join("per_cpu"))?.count().max(1) as u64;
        ensure!(
            count <= BUFFER_KIB / 8,
            "tracefs CPU count exceeds buffer budget"
        );
        self.set("buffer_size_kb", &(BUFFER_KIB / count).to_string())
    }

    pub fn guest(root: &Path, id: &str, mode: Mode, device: Device) -> Result<Self> {
        let instance = Self::new(root, id)?;
        match (device, mode) {
            (Device::VirtioBlk, Mode::Standard) => instance.enable_all(GUEST)?,
            (Device::VirtioBlk, Mode::Instrumented) => {
                instance.enable_all(GUEST)?;
                instance.enable_all(GUEST_RING)?;
            }
            (Device::VirtioFs, _) => instance.enable_all(&[
                "ntrace_virtiofs/virtiofs_submit",
                "ntrace_virtiofs/virtiofs_complete",
            ])?,
        }
        Ok(instance)
    }

    pub fn host(
        root: &Path,
        id: &str,
        processes: &[&Process],
        executable: &Executable,
        device: Device,
    ) -> Result<Self> {
        let mut instance = Self::new(root, id)?;
        let tids = processes
            .iter()
            .flat_map(|process| &process.threads)
            .map(|(tid, _)| tid.to_string())
            .collect::<Vec<_>>()
            .join(" ");
        instance.set("set_event_pid", &tids)?;
        // The directory I/O profile needs MMIO context. Idle enter/exit can overwhelm its buffer.
        instance.enable_all(match device {
            Device::VirtioBlk => HOST,
            Device::VirtioFs => VIRTIOFS_HOST,
        })?;
        for probe in &executable.probes {
            instance.dynamic(&format!(
                "p:{}/{} {}:0x{:x} {}",
                instance.group,
                probe.name,
                executable.path(),
                probe.offset,
                probe.args
            ))?;
            instance.probes.push(probe.name);
            instance.enable(&format!("{}/{}", instance.group, probe.name))?;
        }
        Ok(instance)
    }

    fn enable_all(&self, events: &[&str]) -> Result<()> {
        for event in events {
            self.enable(event)?;
        }
        Ok(())
    }

    fn enable(&self, event: &str) -> Result<()> {
        self.set(&format!("events/{event}/enable"), "1")
    }

    fn path(&self) -> Result<&Path> {
        self.path
            .as_deref()
            .context("trace instance already removed")
    }

    fn set(&self, field: &str, value: &str) -> Result<()> {
        fs::write(self.path()?.join(field), value).with_context(|| format!("write tracefs {field}"))
    }

    fn dynamic(&self, command: &str) -> Result<()> {
        dynamic(&self.root, command)
    }

    pub fn start(&self) -> Result<u64> {
        self.set("tracing_on", "1")?;
        crate::clock::now()
    }

    pub fn freeze(&self) -> Result<u64> {
        self.set("tracing_on", "0")?;
        crate::clock::now()
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        let (trace, mut truncated) = bounded(&self.path()?.join("trace"), TRACE_LIMIT)?;
        let mut stats = Vec::new();
        let mut cpus =
            fs::read_dir(self.path()?.join("per_cpu"))?.collect::<std::io::Result<Vec<_>>>()?;
        cpus.sort_unstable_by_key(|cpu| cpu.file_name());
        for cpu in cpus {
            writeln!(&mut stats, "[{}]", cpu.file_name().to_string_lossy())?;
            let (data, limited) = bounded(
                &cpu.path().join("stats"),
                STATS_LIMIT.saturating_sub(stats.len()),
            )?;
            stats.extend(data);
            truncated |= limited;
            if stats.len() >= STATS_LIMIT {
                truncated = true;
                stats.truncate(STATS_LIMIT);
                break;
            }
        }
        Ok(Snapshot {
            trace,
            stats,
            truncated,
        })
    }

    pub fn cleanup(&mut self) -> Result<()> {
        if let Some(path) = &self.path {
            let _ = self.freeze();
            fs::remove_dir(path).context("remove tracefs instance")?;
            self.path = None;
        }
        while let Some(probe) = self.probes.last() {
            self.dynamic(&format!("-:{}/{probe}", self.group))?;
            self.probes.pop();
        }
        Ok(())
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        if let Err(error) = self.cleanup() {
            crate::log(
                "capture",
                &self.group,
                "cleanup",
                "failed",
                std::time::Instant::now(),
                crate::error_code(&error),
            );
        }
    }
}

fn bounded(path: &Path, cap: usize) -> Result<(Vec<u8>, bool)> {
    let mut data = Vec::new();
    File::open(path)?
        .take(cap as u64 + 1)
        .read_to_end(&mut data)?;
    let truncated = data.len() > cap;
    data.truncate(cap);
    Ok((data, truncated))
}

fn dynamic(root: &Path, command: &str) -> Result<()> {
    writeln!(
        OpenOptions::new()
            .append(true)
            .open(root.join("dynamic_events"))?,
        "{command}"
    )
    .context("apply a managed tracefs dynamic uprobe")
}

pub fn lock(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    // SAFETY: the file remains owned by the caller for the lifetime of the lock.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } < 0 {
        return Err(std::io::Error::last_os_error()).context("acquire NTrace process lock");
    }
    Ok(file)
}

fn managed(name: &str) -> bool {
    name.strip_prefix(PREFIX).is_some_and(|id| {
        id.len() == 32 && uuid::Uuid::parse_str(id).is_ok_and(|id| id.get_version_num() == 4)
    })
}

// The caller holds the exclusive local NTrace lock.
pub fn recover(root: &Path, host: bool) -> Result<()> {
    for entry in fs::read_dir(root.join("instances"))? {
        let entry = entry?;
        if managed(&entry.file_name().to_string_lossy()) {
            let _ = fs::write(entry.path().join("tracing_on"), "0");
            fs::remove_dir(entry.path()).context("recover abandoned NTrace instance")?;
        }
    }
    if host {
        recover_probes(root)?;
    }
    Ok(())
}

fn recover_probes(root: &Path) -> Result<()> {
    let (events, truncated) = bounded(&root.join("dynamic_events"), STATS_LIMIT)?;
    ensure!(
        !truncated,
        "dynamic events exceed NTrace recovery read limit"
    );
    for line in std::str::from_utf8(&events)?.lines() {
        let Some((group, name)) = line
            .split_whitespace()
            .next()
            .and_then(|spec| spec.strip_prefix("p:"))
            .and_then(|spec| spec.split_once('/'))
        else {
            continue;
        };
        if managed(group)
            && matches!(
                name,
                "vmm_queue"
                    | "vmm_pop"
                    | "vmm_used"
                    | "vmm_reset"
                    | "virtiofsd_read"
                    | "virtiofsd_write"
            )
        {
            dynamic(root, &format!("-:{group}/{name}"))?;
        }
    }
    Ok(())
}
