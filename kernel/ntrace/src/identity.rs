use anyhow::{Context, Result, ensure};
use goblin::elf::{
    Elf,
    program_header::{PF_X, PT_LOAD},
};
use serde::Serialize;
use std::fs::{self, File};
use std::os::fd::AsRawFd;
use std::path::Path;

use crate::wire::Mode;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub start_ticks: u64,
    pub peer_pid: u32,
    pub threads: Vec<(u32, u64)>,
}

impl Process {
    pub fn read(proc_root: &Path, pid: u32) -> Result<Self> {
        ensure!(pid > 1 && pid <= i32::MAX as u32, "invalid VMM PID");
        let root = proc_root.join(pid.to_string());
        let start_ticks = task_start(&root)?;
        let mut threads = Vec::new();
        for task in fs::read_dir(root.join("task"))? {
            let task = task?;
            threads.push((
                task.file_name().to_string_lossy().parse()?,
                task_start(&task.path())?,
            ));
        }
        threads.sort_unstable();
        ensure!(
            !threads.is_empty() && threads.len() <= 128,
            "unsupported number of VMM threads"
        );
        ensure!(
            task_start(&root)? == start_ticks,
            "VMM PID changed while registering threads"
        );
        Ok(Self {
            pid,
            start_ticks,
            peer_pid: peer_pid(proc_root, &root)?,
            threads,
        })
    }

    pub fn verify(&self, proc_root: &Path) -> Result<()> {
        ensure!(
            Self::read(proc_root, self.pid)? == *self,
            "VMM PID or thread identity changed during capture"
        );
        Ok(())
    }
}

fn namespace_pids(path: &Path) -> Result<Vec<u32>> {
    let status = fs::read_to_string(path.join("status"))?;
    let ids = status
        .lines()
        .find_map(|line| line.strip_prefix("NSpid:"))
        .context("proc status is missing NSpid")?;
    Ok(ids
        .split_whitespace()
        .map(str::parse)
        .collect::<std::result::Result<_, _>>()?)
}

fn peer_pid(proc_root: &Path, target: &Path) -> Result<u32> {
    let depth = namespace_pids(&proc_root.join("self"))?.len();
    let pids = namespace_pids(target)?;
    let index = depth
        .checked_sub(1)
        .context("daemon PID namespace is unavailable")?;
    let pid = *pids
        .get(index)
        .context("target is outside the visible PID namespace")?;
    let local = Path::new("/proc").join(pid.to_string());
    use std::os::unix::fs::MetadataExt;
    let target_ns = target.join("ns/pid");
    let local_ns = local.join("ns/pid");
    ensure!(
        fs::metadata(target_ns)?.ino() == fs::metadata(local_ns)?.ino()
            && task_start(&local)? == task_start(target)?,
        "target PID is outside the daemon PID namespace"
    );
    Ok(pid)
}

fn task_start(path: &Path) -> Result<u64> {
    let stat = fs::read_to_string(path.join("stat"))?;
    let (_, fields) = stat
        .rsplit_once(") ")
        .context("invalid proc stat comm field")?;
    Ok(fields
        .split_whitespace()
        .nth(19)
        .context("missing proc stat starttime")?
        .parse()?)
}

#[derive(Clone, Copy)]
pub struct Probe {
    pub name: &'static str,
    pub offset: u64,
    pub args: &'static str,
}

#[derive(Clone, Copy)]
pub enum ProbeSet {
    Block(Mode),
    IdentityOnly,
    VirtiofsBackend,
}

pub struct Executable {
    file: File,
    pub build_id: String,
    pub probes: Vec<Probe>,
}

impl Executable {
    pub fn open(proc_root: &Path, pid: u32, expected: &str, set: ProbeSet) -> Result<Self> {
        let file = File::open(proc_root.join(pid.to_string()).join("exe"))
            .context("open VMM executable")?;
        // SAFETY: the operator must keep the running executable immutable during recording.
        let bytes = unsafe { memmap2::Mmap::map(&file) }?;
        let elf = Elf::parse(&bytes)?;
        ensure!(
            elf.is_64 && elf.header.e_machine == goblin::elf::header::EM_X86_64,
            "VMM executable must be x86_64 ELF"
        );
        let build_id = elf_build_id(&elf, &bytes)?;
        validate_id(expected)?;
        verify_build_id("VMM ELF", expected, &build_id)?;
        Ok(Self {
            file,
            build_id,
            probes: probes(&elf, set)?,
        })
    }

    pub fn path(&self) -> String {
        format!("/proc/{}/fd/{}", std::process::id(), self.file.as_raw_fd())
    }

    pub fn verify(&self, proc_root: &Path, pid: u32) -> Result<()> {
        use std::os::unix::fs::MetadataExt;
        let current = fs::metadata(proc_root.join(pid.to_string()).join("exe"))?;
        let pinned = self.file.metadata()?;
        ensure!(
            (current.dev(), current.ino()) == (pinned.dev(), pinned.ino()),
            "VMM executable changed during capture"
        );
        Ok(())
    }
}

fn elf_build_id(elf: &Elf<'_>, bytes: &[u8]) -> Result<String> {
    if let Some(notes) = elf.iter_note_sections(bytes, None) {
        for note in notes {
            let note = note?;
            if note.name == "GNU" && note.n_type == 3 {
                return Ok(hex(note.desc));
            }
        }
    }
    anyhow::bail!("VMM ELF has no GNU build ID note")
}

fn probes(elf: &Elf<'_>, set: ProbeSet) -> Result<Vec<Probe>> {
    let mut probes = Vec::new();
    let names: &[(&str, &str, &str)] = match set {
        ProbeSet::IdentityOnly => &[],
        ProbeSet::VirtiofsBackend => &[
            ("virtiofsd_read", "13PassthroughFsE4read", ""),
            ("virtiofsd_write", "13PassthroughFsE5write", ""),
        ],
        ProbeSet::Block(Mode::Standard) => &[("vmm_queue", "", "")],
        ProbeSet::Block(Mode::Instrumented) => &[
            (
                "vmm_pop",
                "ntrace_v1_vmm_pop",
                "ring=%di:x64 idx=%si:u16 head=%dx:u16",
            ),
            (
                "vmm_used",
                "ntrace_v1_vmm_used",
                "ring=%di:x64 idx=%si:u16 head=%dx:u16",
            ),
            ("vmm_reset", "ntrace_v1_vmm_reset", "ring=%di:x64"),
        ],
    };
    for &(name, symbol, args) in names {
        let symbols = elf.syms.iter().filter(|sym| {
            sym.is_function()
                && elf
                    .strtab
                    .get_at(sym.st_name)
                    .is_some_and(|candidate| matches_symbol(candidate, name, symbol))
        });
        let addresses: std::collections::BTreeSet<_> = symbols.map(|sym| sym.st_value).collect();
        ensure!(
            addresses.len() == 1,
            "VMM probe {name} needs one executable symbol, found {}",
            addresses.len()
        );
        let address = *addresses.first().unwrap();
        probes.push(Probe {
            name,
            offset: file_offset(elf, address)?,
            args,
        });
    }
    Ok(probes)
}

fn matches_symbol(candidate: &str, name: &str, symbol: &str) -> bool {
    if name == "vmm_queue" {
        candidate.contains("11VirtioBlock13process_queue")
            || (candidate.contains("11VirtioBlockE") && candidate.contains("13process_queue"))
    } else if name.starts_with("virtiofsd_") {
        candidate.contains("9virtiofsd6server") && candidate.contains(symbol)
    } else {
        candidate == symbol
    }
}

fn file_offset(elf: &Elf<'_>, address: u64) -> Result<u64> {
    elf.program_headers
        .iter()
        .filter(|ph| ph.p_type == PT_LOAD && ph.p_flags & PF_X != 0)
        .find_map(|ph| {
            let delta = address.checked_sub(ph.p_vaddr)?;
            (delta < ph.p_filesz)
                .then_some(delta)
                .and_then(|delta| ph.p_offset.checked_add(delta))
        })
        .context("probe symbol is outside a file-backed executable ELF segment")
}

#[derive(Debug)]
pub struct BuildMismatch(&'static str);

impl std::fmt::Display for BuildMismatch {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{} GNU build ID mismatch", self.0)
    }
}

impl std::error::Error for BuildMismatch {}

pub fn verify_build_id(layer: &'static str, expected: &str, actual: &str) -> Result<()> {
    if actual.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err(BuildMismatch(layer).into())
    }
}

pub fn validate_id(id: &str) -> Result<()> {
    ensure!(
        (8..=128).contains(&id.len())
            && id.len().is_multiple_of(2)
            && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid GNU build ID"
    );
    Ok(())
}

pub fn kernel_build_id() -> Result<String> {
    kernel_note(&fs::read("/sys/kernel/notes").context("read running kernel notes")?)
}

fn kernel_note(mut bytes: &[u8]) -> Result<String> {
    while bytes.len() >= 12 {
        let length =
            |offset| u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        let (name_len, desc_len, kind) = (length(0), length(4), length(8));
        let desc_start = 12 + name_len.next_multiple_of(4);
        let end = desc_start + desc_len.next_multiple_of(4);
        ensure!(end <= bytes.len(), "truncated kernel ELF note");
        if kind == 3 && &bytes[12..12 + name_len] == b"GNU\0" {
            return Ok(hex(&bytes[desc_start..desc_start + desc_len]));
        }
        bytes = &bytes[end..];
    }
    anyhow::bail!("running kernel has no GNU build ID note")
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(out, "{byte:02x}").unwrap();
    }
    out
}
