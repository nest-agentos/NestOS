use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;

use crate::wire::{CONTROL_LIMIT, Deadline, IO_TIMEOUT, local_peer};

pub fn verify_cid(path: &Path, expected_pid: u32, cid: u32) -> Result<()> {
    let stream = local_peer(path, expected_pid).context("connect to QEMU QMP")?;
    let mut reader = BufReader::new(Deadline::new(&stream, IO_TIMEOUT));
    let hello = message(&mut reader)?;
    ensure!(hello.get("QMP").is_some(), "invalid QMP greeting");
    let mut writer = Deadline::new(&stream, IO_TIMEOUT);
    for (id, request) in [
        (1, json!({"execute": "qmp_capabilities", "id": 1})),
        (
            2,
            json!({"execute": "qom-get", "arguments": {
            "path": "/machine/peripheral/ntrace-vsock", "property": "guest-cid"
        }, "id": 2}),
        ),
    ] {
        writeln!(writer, "{request}")?;
        let response = reply(&mut reader, id)?;
        if id == 2 {
            ensure!(
                response.as_u64() == Some(cid.into()),
                "QEMU guest-cid differs from target"
            );
        }
    }
    Ok(())
}

fn message(stream: &mut impl BufRead) -> Result<Value> {
    let mut line = String::new();
    let length = stream.take(CONTROL_LIMIT as u64).read_line(&mut line)?;
    ensure!(
        length > 0 && line.ends_with('\n'),
        "incomplete or oversized QMP message"
    );
    Ok(serde_json::from_str(&line)?)
}

fn reply(stream: &mut impl BufRead, id: u64) -> Result<Value> {
    for _ in 0..64 {
        let mut value = message(stream)?;
        if value["id"].as_u64() == Some(id) {
            return value
                .get_mut("return")
                .map(Value::take)
                .with_context(|| format!("QMP request failed: {}", value["error"]["desc"]));
        }
    }
    bail!("no QMP reply for request {id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_qmp_events_and_unrelated_responses() {
        let mut messages =
            &b"{\"event\":\"RESET\"}\n{\"return\":99,\"id\":1}\n{\"return\":88,\"id\":2}\n"[..];
        assert_eq!(reply(&mut messages, 2).unwrap(), json!(88));
    }

    #[test]
    fn rejects_an_oversized_qmp_line() {
        let line = vec![b'a'; CONTROL_LIMIT + 1];
        assert!(message(&mut &line[..]).is_err());
    }
}
