use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufWriter, Write};
use std::path::Path;

use crate::{
    clock::Mapping,
    control::write_new,
    wire::{Device, Mode},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
enum Layer {
    Guest,
    Kvm,
    Vmm,
    Backend,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct RingKey {
    ring: u64,
    idx: u16,
    head: u16,
}

#[derive(Debug, Serialize)]
struct Event {
    layer: Layer,
    name: String,
    timestamp_ns: u64,
    host_timestamp_ns: Option<u64>,
    cpu: u32,
    tid: u32,
    ring: Option<RingKey>,
    kvm: Option<KvmEvent>,
    fuse: Option<FuseEvent>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum KvmEvent {
    Entry {
        vcpu: u32,
    },
    Exit {
        vcpu: u32,
        reason: String,
    },
    FastMmio {
        gpa: u64,
    },
    Mmio {
        access: String,
        length: u64,
        gpa: u64,
    },
}

fn kvm_event(name: &str, fields: &str) -> Option<KvmEvent> {
    let mut fields = fields.split_whitespace();
    match (name, fields.next()?) {
        ("kvm_entry", "vcpu") => Some(KvmEvent::Entry {
            vcpu: fields.next()?.trim_end_matches(',').parse().ok()?,
        }),
        ("kvm_exit", "vcpu") => {
            let vcpu = fields.next()?.parse().ok()?;
            if fields.next()? != "reason" {
                return None;
            }
            let reason = fields
                .take_while(|part| *part != "rip")
                .take(4)
                .collect::<Vec<_>>()
                .join(" ");
            Some(KvmEvent::Exit { vcpu, reason })
        }
        ("kvm_fast_mmio", "fast") => {
            if fields.next()? != "mmio" || fields.next()? != "at" || fields.next()? != "gpa" {
                return None;
            }
            Some(KvmEvent::FastMmio {
                gpa: number(fields.next()?)?,
            })
        }
        ("kvm_mmio", "mmio") => {
            let access = fields.next()?.to_owned();
            if fields.next()? != "len" {
                return None;
            }
            let length = number(fields.next()?)?;
            if fields.next()? != "gpa" {
                return None;
            }
            Some(KvmEvent::Mmio {
                access,
                length,
                gpa: number(fields.next()?)?,
            })
        }
        _ => None,
    }
}

#[derive(Debug, Serialize)]
struct FuseEvent {
    connection: u64,
    unique: u64,
    opcode: u64,
    result: i32,
}

fn fuse_event(name: &str, fields: &str) -> Option<FuseEvent> {
    if !matches!(name, "virtiofs_submit" | "virtiofs_complete") {
        return None;
    }
    Some(FuseEvent {
        connection: number(token(fields, "connection=")?)?,
        unique: number(token(fields, "unique=")?)?,
        opcode: number(token(fields, "opcode=")?)?,
        result: token(fields, "result=")?.parse().ok()?,
    })
}

const RING_EVENTS: [&str; 6] = [
    "guest_submit",
    "guest_complete",
    "guest_reset",
    "vmm_pop",
    "vmm_used",
    "vmm_reset",
];

fn timestamp(value: &str) -> Option<u64> {
    let (seconds, subsecond) = value.strip_suffix(':')?.split_once('.')?;
    if subsecond.len() > 9 || subsecond.is_empty() {
        return None;
    }
    let nanos = subsecond.parse::<u64>().ok()? * 10u64.pow(9 - subsecond.len() as u32);
    seconds
        .parse::<u64>()
        .ok()?
        .checked_mul(1_000_000_000)?
        .checked_add(nanos)
}

fn token<'a>(fields: &'a str, name: &str) -> Option<&'a str> {
    fields
        .split_whitespace()
        .find_map(|word| word.strip_prefix(name))
}

fn number(value: &str) -> Option<u64> {
    if let Some(hex) = value.strip_prefix("0x") {
        u64::from_str_radix(hex, 16).ok()
    } else {
        value.parse().ok()
    }
}

fn ring_key(name: &str, fields: &str) -> Option<RingKey> {
    if !RING_EVENTS.contains(&name) {
        return None;
    }
    let ring = number(token(fields, "ring=")?)?;
    if name.ends_with("_reset") {
        return Some(RingKey {
            ring,
            idx: 0,
            head: 0,
        });
    }
    let idx = u16::try_from(number(token(fields, "idx=")?)?).ok()?;
    let head = u16::try_from(number(token(fields, "head=")?)?).ok()?;
    Some(RingKey { ring, idx, head })
}

fn parse_line(line: &str, guest: bool, mapping: Option<&Mapping>) -> Option<Event> {
    let (thread, cpu, tail) = locate_cpu(line)?;
    let tid = thread.trim_end().rsplit_once('-')?.1.parse().ok()?;
    let (_, tail) = tail.trim_start().split_once(char::is_whitespace)?;
    let (time, tail) = tail.trim_start().split_once(char::is_whitespace)?;
    let timestamp_ns = timestamp(time)?;
    let (name, fields) = tail.trim_start().split_once(':')?;
    let layer = if guest {
        Layer::Guest
    } else if name.starts_with("kvm_") {
        Layer::Kvm
    } else if name.starts_with("virtiofsd_") {
        Layer::Backend
    } else {
        Layer::Vmm
    };
    if !admitted(name, layer) {
        return None;
    }
    let ring = ring_key(name, fields);
    if RING_EVENTS.contains(&name) && ring.is_none() {
        return None;
    }
    let host_timestamp_ns = if guest {
        mapping.and_then(|mapping| mapping.to_host(timestamp_ns))
    } else {
        Some(timestamp_ns)
    };
    let fuse = fuse_event(name, fields);
    if matches!(name, "virtiofs_submit" | "virtiofs_complete") && fuse.is_none() {
        return None;
    }
    Some(Event {
        layer,
        name: name.to_owned(),
        timestamp_ns,
        host_timestamp_ns,
        cpu,
        tid,
        ring,
        kvm: kvm_event(name, fields),
        fuse,
    })
}

fn locate_cpu(line: &str) -> Option<(&str, u32, &str)> {
    // A task name may contain spaces or brackets. Find the CPU column followed by IRQ flags.
    for (offset, _) in line.match_indices(" [") {
        let (cpu, tail) = line[offset + 2..].split_once(']')?;
        if let Ok(cpu) = cpu.parse::<u32>() {
            let flags = tail.split_whitespace().next()?;
            if flags.starts_with(['.', 'd', 'D', 'b', 'X']) {
                return Some((&line[..offset], cpu, tail));
            }
        }
    }
    None
}

fn admitted(name: &str, layer: Layer) -> bool {
    match layer {
        Layer::Guest => matches!(
            name,
            "block_rq_issue"
                | "block_rq_complete"
                | "guest_submit"
                | "guest_complete"
                | "guest_reset"
                | "virtiofs_submit"
                | "virtiofs_complete"
        ),
        Layer::Kvm => matches!(
            name,
            "kvm_entry" | "kvm_exit" | "kvm_mmio" | "kvm_fast_mmio"
        ),
        Layer::Backend => matches!(name, "virtiofsd_read" | "virtiofsd_write"),
        Layer::Vmm => matches!(name, "vmm_queue" | "vmm_pop" | "vmm_used" | "vmm_reset"),
    }
}

fn parse(raw: &[u8], guest: bool, mapping: Option<&Mapping>, events: &mut Vec<Event>) -> usize {
    let mut invalid = 0;
    for line in raw
        .split(|&byte| byte == b'\n')
        .filter(|line| !line.is_empty() && line[0] != b'#')
    {
        match parse_line(&String::from_utf8_lossy(line), guest, mapping) {
            Some(event) => events.push(event),
            None => invalid += 1,
        }
    }
    invalid
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct Loss {
    overwritten: u64,
    commit_overrun: u64,
    dropped: u64,
}

fn loss(raw: &[u8]) -> Option<Loss> {
    let text = std::str::from_utf8(raw).ok()?;
    let mut total = Loss {
        overwritten: 0,
        commit_overrun: 0,
        dropped: 0,
    };
    let mut cpus = 0;
    for section in text
        .split("\n[cpu")
        .flat_map(|part| part.strip_prefix("[cpu").or(Some(part)))
    {
        let stat = |name| section.lines().find_map(|line| token_value(line, name));
        total.overwritten = total.overwritten.checked_add(stat("overrun")?)?;
        total.commit_overrun = total.commit_overrun.checked_add(stat("commit overrun")?)?;
        total.dropped = total.dropped.checked_add(stat("dropped events")?)?;
        cpus += 1;
    }
    (cpus > 0).then_some(total)
}

fn token_value(line: &str, name: &str) -> Option<u64> {
    let (key, value) = line.trim().split_once(':')?;
    if key != name {
        return None;
    }
    value.trim().parse().ok()
}

#[derive(Debug, Serialize)]
struct Edge {
    from: usize,
    to: usize,
    confidence: &'static str,
    latency_ns: Option<u64>,
    precision: &'static str,
}

#[derive(Serialize)]
pub struct Summary {
    pub reasons: Vec<String>,
    mode: Mode,
    guest_events: usize,
    kvm_events: usize,
    vmm_events: usize,
    backend_events: usize,
    guest_fuse_requests: usize,
    host_loss: Option<Loss>,
    guest_loss: Option<Loss>,
    exact_submit_to_pop: usize,
    exact_used_to_complete: usize,
    complete_requests: usize,
    vcpu_host_tids: BTreeMap<u32, BTreeSet<u32>>,
    guest_ring_events_without_exact_edge: usize,
    kvm_request_confidence: &'static str,
}

pub fn analyze(
    directory: &Path,
    mode: Mode,
    device: Device,
    mapping: Option<&Mapping>,
    failures: &[String],
    threads: &[(u32, u64)],
) -> Result<Summary> {
    let mut events = Vec::new();
    let mut reasons = failures.to_vec();
    let (host_loss, guest_loss) = load(directory, mapping, &mut events, &mut reasons)?;
    validate_streams(&mut events, &mut reasons, threads, mapping.is_some());
    let [guest_events, kvm_events, vmm_events, backend_events] =
        layer_counts(&events, device, &mut reasons);
    let fuse_requests = fuse_requests(&events);
    if device == Device::VirtioFs && fuse_requests.is_empty() {
        reasons.push("no paired Guest virtio-fs requests in the recording window".into());
    }
    let ring_events = events
        .iter()
        .filter(|event| matches!(event.name.as_str(), "guest_submit" | "guest_complete"))
        .count();
    let (submit, complete) = edges(mode, &events, mapping, &reasons);
    let requests = requests(&events, &submit, &complete);
    if mode == Mode::Instrumented && requests.is_empty() {
        reasons.push("no complete cross-layer ring evidence for both directions".into());
    }
    let summary = Summary {
        reasons,
        mode,
        guest_events,
        kvm_events,
        vmm_events,
        backend_events,
        guest_fuse_requests: fuse_requests.len(),
        host_loss,
        guest_loss,
        exact_submit_to_pop: submit.len(),
        exact_used_to_complete: complete.len(),
        complete_requests: requests.len(),
        vcpu_host_tids: vcpus(&events),
        guest_ring_events_without_exact_edge: ring_events - submit.len() - complete.len(),
        kvm_request_confidence: "unknown",
    };
    save(directory, &events, &summary, submit, complete, requests)?;
    if device == Device::VirtioFs {
        write_new(
            &directory.join("fuse-requests.json"),
            &serde_json::to_vec_pretty(&fuse_requests)?,
        )?;
    }
    Ok(summary)
}

fn layer_counts(events: &[Event], device: Device, reasons: &mut Vec<String>) -> [usize; 4] {
    let mut counts = [0; 4];
    for event in events {
        counts[event.layer as usize] += 1;
    }
    let device_layer = match device {
        Device::VirtioBlk => (Layer::Vmm, "VMM"),
        Device::VirtioFs => (Layer::Backend, "virtiofsd"),
    };
    for (layer, label) in [
        (Layer::Guest, "Guest"),
        (Layer::Kvm, "Host KVM"),
        device_layer,
    ] {
        if counts[layer as usize] == 0 {
            reasons.push(format!("no {label} events in the recording window"));
        }
    }
    counts
}

#[derive(Serialize)]
struct FuseRequest {
    from: usize,
    to: usize,
    latency_ns: u64,
}

fn fuse_requests(events: &[Event]) -> Vec<FuseRequest> {
    let mut active = BTreeMap::new();
    let mut result = Vec::new();
    for (id, event) in events.iter().enumerate() {
        let Some(fuse) = &event.fuse else {
            continue;
        };
        let key = (fuse.connection, fuse.unique);
        if event.name == "virtiofs_submit" {
            active
                .entry(key)
                .and_modify(|value| *value = None)
                .or_insert(Some(id));
        } else if let Some(Some(from)) = active.remove(&key)
            && events[from]
                .fuse
                .as_ref()
                .is_some_and(|start| start.opcode == fuse.opcode)
            && let Some(latency_ns) = event.timestamp_ns.checked_sub(events[from].timestamp_ns)
        {
            result.push(FuseRequest {
                from,
                to: id,
                latency_ns,
            });
        }
    }
    result
}

fn validate_streams(
    events: &mut Vec<Event>,
    reasons: &mut Vec<String>,
    threads: &[(u32, u64)],
    calibrated: bool,
) {
    let allowed: BTreeSet<_> = threads.iter().map(|&(tid, _)| tid).collect();
    let before = events.len();
    events.retain(|event| event.layer == Layer::Guest || allowed.contains(&event.tid));
    if events.len() != before {
        reasons.push("host trace contained events outside the registered VMM threads".into());
    }
    if calibrated && events.iter().any(|event| event.host_timestamp_ns.is_none()) {
        reasons.push("Guest trace contains timestamps outside the calibrated interval".into());
    }
}

fn load(
    directory: &Path,
    mapping: Option<&Mapping>,
    events: &mut Vec<Event>,
    reasons: &mut Vec<String>,
) -> Result<(Option<Loss>, Option<Loss>)> {
    let host = load_stream(directory, "host", false, mapping, events, reasons)?;
    let guest = load_stream(directory, "guest", true, mapping, events, reasons)?;
    Ok((host, guest))
}

fn load_stream(
    directory: &Path,
    name: &str,
    guest: bool,
    mapping: Option<&Mapping>,
    events: &mut Vec<Event>,
    reasons: &mut Vec<String>,
) -> Result<Option<Loss>> {
    let raw = read_artifact(directory, name, "trace")?;
    if let Some(raw) = raw {
        let invalid = parse(&raw, guest, mapping, events);
        if invalid != 0 {
            reasons.push(format!(
                "{name}: {invalid} trace rows could not be normalized"
            ));
        }
    } else {
        reasons.push(format!("{name} raw trace is unavailable"));
    }
    let counts = read_artifact(directory, name, "stats")?
        .as_deref()
        .and_then(loss);
    match &counts {
        Some(loss) if loss.overwritten != 0 || loss.commit_overrun != 0 || loss.dropped != 0 => {
            reasons.push(format!("{name} trace buffer lost events"))
        }
        None => reasons.push(format!("{name} trace buffer loss is unknown")),
        _ => {}
    }
    Ok(counts)
}

fn read_artifact(directory: &Path, name: &str, extension: &str) -> Result<Option<Vec<u8>>> {
    match fs::read(directory.join(format!("raw/{name}.{extension}"))) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn edges(
    mode: Mode,
    events: &[Event],
    mapping: Option<&Mapping>,
    reasons: &[String],
) -> (Vec<Edge>, Vec<Edge>) {
    let Some(mapping) = mapping else {
        return (Vec::new(), Vec::new());
    };
    if mode != Mode::Instrumented || !reasons.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let reset = ambiguous_rings(events);
    (
        match_events(
            events,
            &reset,
            "guest_submit",
            "vmm_pop",
            mapping.uncertainty_ns,
        ),
        match_events(
            events,
            &reset,
            "vmm_used",
            "guest_complete",
            mapping.uncertainty_ns,
        ),
    )
}

fn ambiguous_rings(events: &[Event]) -> BTreeSet<u64> {
    let mut ambiguous = BTreeSet::new();
    let mut totals = BTreeMap::new();
    for event in events {
        let Some(key) = event.ring else {
            continue;
        };
        let count = totals
            .entry((key.ring, event.name.as_str()))
            .or_insert(0u32);
        *count += 1;
        // A half-cycle plus bounded in-flight descriptors cannot alias a full wrap.
        if event.name.ends_with("_reset") || *count >= 32768 {
            ambiguous.insert(key.ring);
        }
    }
    ambiguous
}

fn vcpus(events: &[Event]) -> BTreeMap<u32, BTreeSet<u32>> {
    let mut result: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
    for event in events {
        if let Some(KvmEvent::Entry { vcpu } | KvmEvent::Exit { vcpu, .. }) = event.kvm {
            result.entry(vcpu).or_default().insert(event.tid);
        }
    }
    result
}

#[derive(Serialize)]
struct RequestChain {
    guest_submit: usize,
    vmm_pop: usize,
    vmm_used: usize,
    guest_complete: usize,
    guest_duration_ns: u64,
    vmm_duration_ns: u64,
}

fn requests(events: &[Event], submits: &[Edge], completions: &[Edge]) -> Vec<RequestChain> {
    let submit: BTreeMap<_, _> = submits.iter().map(|edge| (edge.from, edge.to)).collect();
    let complete: BTreeMap<_, _> = completions
        .iter()
        .map(|edge| (edge.to, edge.from))
        .collect();
    let mut active = BTreeMap::new();
    let mut chains = Vec::new();
    for (id, event) in events.iter().enumerate() {
        let Some(ring) = event.ring else {
            continue;
        };
        let key = (ring.ring, ring.head);
        if event.name == "guest_submit" {
            active
                .entry(key)
                .and_modify(|value| *value = None)
                .or_insert(Some(id));
        } else if event.name == "guest_complete"
            && let (Some(Some(start)), Some(&used)) = (active.remove(&key), complete.get(&id))
            && let Some(&pop) = submit.get(&start)
            && let Some(chain) = chain(events, start, pop, used, id)
        {
            chains.push(chain);
        }
    }
    chains
}

fn chain(
    events: &[Event],
    start: usize,
    pop: usize,
    used: usize,
    end: usize,
) -> Option<RequestChain> {
    let guest_duration_ns = events[end]
        .timestamp_ns
        .checked_sub(events[start].timestamp_ns)?;
    let vmm_duration_ns = events[used]
        .timestamp_ns
        .checked_sub(events[pop].timestamp_ns)?;
    // Equal timestamps in tracefs text have insufficient ordering precision for head reuse.
    if guest_duration_ns == 0 || pop >= used {
        return None;
    }
    Some(RequestChain {
        guest_submit: start,
        vmm_pop: pop,
        vmm_used: used,
        guest_complete: end,
        guest_duration_ns,
        vmm_duration_ns,
    })
}

fn unique(
    events: &[Event],
    name: &str,
    reset: &BTreeSet<u64>,
) -> BTreeMap<(u64, u16), Option<(usize, RingKey)>> {
    let mut keys = BTreeMap::new();
    for (id, event) in events
        .iter()
        .enumerate()
        .filter(|(_, event)| event.name == name)
    {
        if let Some(key) = event.ring.filter(|key| !reset.contains(&key.ring)) {
            // Index reuse (wrap or a rolled-back pop) is ambiguous even when the heads differ.
            keys.entry((key.ring, key.idx))
                .and_modify(|entry| *entry = None)
                .or_insert(Some((id, key)));
        }
    }
    keys
}

fn match_events(
    events: &[Event],
    reset: &BTreeSet<u64>,
    from: &str,
    to: &str,
    uncertainty: u64,
) -> Vec<Edge> {
    let to = unique(events, to, reset);
    unique(events, from, reset)
        .into_iter()
        .filter_map(|(index, source)| {
            let (source, expected) = source?;
            let (target, actual) = to.get(&index).copied().flatten()?;
            if expected != actual {
                return None;
            }
            build_edge(events, source, target, uncertainty)
        })
        .collect()
}

fn build_edge(events: &[Event], source: usize, target: usize, uncertainty: u64) -> Option<Edge> {
    let a = events[source].host_timestamp_ns?;
    let b = events[target].host_timestamp_ns?;
    // Reject contradictory order and pairs too far apart for the short-capture profile.
    if a > b.saturating_add(uncertainty) || a.abs_diff(b) > 100_000_000 {
        return None;
    }
    let precise = b.saturating_sub(a) > uncertainty;
    Some(Edge {
        from: source,
        to: target,
        confidence: "exact",
        latency_ns: precise.then(|| b - a),
        precision: if precise { "bounded" } else { "low_precision" },
    })
}

fn save(
    directory: &Path,
    events: &[Event],
    summary: &Summary,
    submit: Vec<Edge>,
    complete: Vec<Edge>,
    requests: Vec<RequestChain>,
) -> Result<()> {
    write_new(
        &directory.join("summary.json"),
        &serde_json::to_vec_pretty(summary)?,
    )?;
    write_new(
        &directory.join("correlation.json"),
        &serde_json::to_vec_pretty(&json!({
            "submit_to_pop": submit, "used_to_complete": complete, "requests": requests, "kvm_request_confidence": "unknown"
        }))?,
    )?;
    let mut normalized = BufWriter::new(fs::File::create_new(directory.join("events.jsonl"))?);
    for (id, event) in events.iter().enumerate() {
        serde_json::to_writer(&mut normalized, &(id, event))?;
        normalized.write_all(b"\n")?;
    }
    normalized.flush()?;
    export(directory, events)
}

fn export(directory: &Path, events: &[Event]) -> Result<()> {
    let mut file = BufWriter::new(fs::File::create_new(
        directory.join("timeline.perfetto.json"),
    )?);
    file.write_all(b"{\"traceEvents\":[")?;
    let origin = events
        .iter()
        .filter_map(|event| event.host_timestamp_ns)
        .min()
        .unwrap_or(0);
    for (index, event) in events
        .iter()
        .filter(|event| event.host_timestamp_ns.is_some())
        .enumerate()
    {
        let delta = event
            .host_timestamp_ns
            .context("missing normalized timestamp")?
            .checked_sub(origin);
        ensure!(delta.is_some(), "timestamp precedes timeline origin");
        if index != 0 {
            file.write_all(b",")?;
        }
        serde_json::to_writer(
            &mut file,
            &json!({
                "name": event.name, "cat": event.layer, "ph": "i", "s": "t",
                "ts": delta.unwrap() as f64 / 1000.0, "pid": event.layer as u8 + 1, "tid": event.tid,
                "args": { "cpu": event.cpu, "ring": event.ring, "kvm": event.kvm, "fuse": event.fuse }
            }),
        )?;
    }
    file.write_all(b"]}")?;
    file.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tracefs_abi() {
        let event = parse_line("     firecracker-720 [003] ..... 481.121156: vmm_pop: (0x1) ring=0x500 idx=65535 head=2", false, None).unwrap();
        assert_eq!(event.timestamp_ns, 481_121_156_000);
        assert_eq!(event.tid, 720);
        let guest = parse_line("          <idle>-0       [000] d.h2.     1.822295: guest_complete: ring=0x500 idx=65535 head=2", true, None).unwrap();
        assert_eq!(guest.timestamp_ns, 1_822_295_000);
        assert_eq!(guest.tid, 0);
        assert_eq!(
            event.ring,
            Some(RingKey {
                ring: 1280,
                idx: 65535,
                head: 2
            })
        );
    }

    #[test]
    fn rejects_duplicate_index_and_reset_and_reports_low_precision() {
        let line = |name: &str, ns, idx, head| Event {
            layer: Layer::Guest,
            name: name.into(),
            timestamp_ns: ns,
            host_timestamp_ns: Some(ns),
            cpu: 0,
            tid: 1,
            kvm: None,
            fuse: None,
            ring: Some(RingKey {
                ring: 16,
                idx,
                head,
            }),
        };
        let mut events = vec![
            line("guest_submit", 100, 65535, 2),
            line("vmm_pop", 101, 65535, 2),
            line("guest_submit", 102, 0, 2),
            line("vmm_pop", 104, 0, 2),
        ];
        let result = match_events(&events, &BTreeSet::new(), "guest_submit", "vmm_pop", 1);
        assert_eq!(result.len(), 2);
        assert_eq!(result[1].latency_ns, None);
        events.push(line("vmm_pop", 110, 0, 3));
        assert_eq!(
            match_events(&events, &BTreeSet::new(), "guest_submit", "vmm_pop", 1).len(),
            1
        );
        assert!(
            match_events(&events, &BTreeSet::from([16]), "guest_submit", "vmm_pop", 1).is_empty()
        );
    }

    #[test]
    fn exports_host_evidence_when_guest_artifact_is_unavailable() {
        let session = tempfile::tempdir().unwrap();
        let path = session.path();
        fs::create_dir(path.join("raw")).unwrap();
        fs::write(
            path.join("raw/host.trace"),
            b"firecracker-42 [003] ..... 3.000001: kvm_entry: vcpu 0, rip 0x1000\n",
        )
        .unwrap();
        fs::write(
            path.join("raw/host.stats"),
            b"[cpu3]\noverrun: 0\ncommit overrun: 0\ndropped events: 0\n",
        )
        .unwrap();
        let summary = analyze(
            path,
            Mode::Instrumented,
            Device::VirtioBlk,
            None,
            &[],
            &[(42, 100)],
        )
        .unwrap();
        assert_eq!(summary.kvm_events, 1);
        assert_eq!(summary.complete_requests, 0);
        assert_eq!(summary.guest_loss, None);
        assert!(
            summary
                .reasons
                .iter()
                .any(|reason| reason.contains("guest raw trace"))
        );
        assert!(
            fs::read_to_string(path.join("timeline.perfetto.json"))
                .unwrap()
                .contains("kvm_entry")
        );
    }

    #[test]
    fn fuse_pairs_are_scoped_to_connection() {
        let mut events = Vec::new();
        for (name, timestamp, connection) in [
            ("virtiofs_submit", "1.000001", 12),
            ("virtiofs_complete", "1.000002", 13),
            ("virtiofs_complete", "1.000004", 12),
        ] {
            let row = format!(
                "cat-4 [000] ..... {timestamp}: {name}: connection={connection} unique=2 opcode=15 result=0"
            );
            events.push(parse_line(&row, true, None).unwrap());
        }
        let matched = fuse_requests(&events);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].latency_ns, 3_000);
        assert_eq!(matched[0].to, 2);
    }

    #[test]
    fn missing_loss_stats_are_unknown() {
        let stats = b"[cpu0]\noverrun: 3\ncommit overrun: 0\ndropped events: 1\n[cpu1]\noverrun: 2\ncommit overrun: 0\ndropped events: 0\n";
        assert_eq!(
            loss(stats),
            Some(Loss {
                overwritten: 5,
                commit_overrun: 0,
                dropped: 1
            })
        );
        assert_eq!(loss(b"[cpu0]\noverrun: 0\n"), None);
    }
}
