use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

pub const MAX_UNCERTAINTY_NS: u64 = 5_000_000;

pub fn now() -> Result<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: time is writable for clock_gettime.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut time) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(u64::try_from(time.tv_sec)? * 1_000_000_000 + u64::try_from(time.tv_nsec)?)
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Sample {
    pub host_send: u64,
    pub guest_recv: u64,
    pub guest_send: u64,
    pub host_recv: u64,
}

impl Sample {
    fn latency(self) -> Option<u64> {
        self.host_recv
            .checked_sub(self.host_send)?
            .checked_sub(self.guest_send.checked_sub(self.guest_recv)?)
    }

    fn midpoint(self) -> (u64, u64) {
        (
            self.guest_recv.midpoint(self.guest_send),
            self.host_send.midpoint(self.host_recv),
        )
    }
}

#[derive(Debug, Serialize)]
pub struct Mapping {
    pub guest_anchor_ns: u64,
    pub host_anchor_ns: u64,
    pub guest_end_ns: u64,
    pub scale: f64,
    pub uncertainty_ns: u64,
}

pub fn calibrate(before: &[Sample], after: &[Sample]) -> Result<Mapping> {
    let (first, first_rtt) = best(before)?;
    let (last, last_rtt) = best(after)?;
    let (guest, host) = first.midpoint();
    let (guest_end, host_end) = last.midpoint();
    ensure!(
        guest_end > guest && host_end > host,
        "clock discontinuity between calibrations"
    );
    let guest_delta = guest_end - guest;
    let host_delta = host_end - host;
    let uncertainty = first_rtt.max(last_rtt).div_ceil(2).saturating_add(1_000);
    ensure!(
        uncertainty <= MAX_UNCERTAINTY_NS,
        "clock uncertainty {uncertainty} ns exceeds limit"
    );
    ensure!(
        guest_delta.abs_diff(host_delta) <= uncertainty * 2 + guest_delta / 1000,
        "clock rate changed beyond tolerance"
    );
    Ok(Mapping {
        guest_anchor_ns: guest,
        host_anchor_ns: host,
        guest_end_ns: guest_end,
        scale: host_delta as f64 / guest_delta as f64,
        uncertainty_ns: uncertainty,
    })
}

fn best(samples: &[Sample]) -> Result<(Sample, u64)> {
    samples
        .iter()
        .filter_map(|sample| Some((*sample, sample.latency()?)))
        .min_by_key(|(_, rtt)| *rtt)
        .ok_or_else(|| anyhow::anyhow!("no valid clock samples"))
}

impl Mapping {
    pub fn to_host(&self, timestamp: u64) -> Option<u64> {
        if timestamp < self.guest_anchor_ns || timestamp > self.guest_end_ns {
            return None;
        }
        let shift = (timestamp - self.guest_anchor_ns) as f64 * self.scale;
        self.host_anchor_ns.checked_add(shift.round() as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(host: u64, guest: u64, rtt: u64) -> Sample {
        Sample {
            host_send: host - rtt / 2,
            guest_recv: guest,
            guest_send: guest,
            host_recv: host + rtt / 2,
        }
    }

    #[test]
    fn rejects_bad_samples_and_maps_only_bracketed_events() {
        let mapping = calibrate(&[sample(1000, 5000, 20)], &[sample(10000, 14000, 30)]).unwrap();
        assert_eq!(mapping.to_host(6000), Some(2000));
        assert_eq!(mapping.to_host(4999), None);
        assert!(calibrate(&[sample(1000, 5000, 20)], &[sample(10000, 3000, 30)]).is_err());
    }
}
