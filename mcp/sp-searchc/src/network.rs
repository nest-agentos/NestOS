use std::{
    error::Error,
    fmt,
    net::{IpAddr, SocketAddr},
    sync::{Arc, LazyLock},
    time::Duration,
};

use ipnet::IpNet;
use reqwest::{
    Client, Response, StatusCode, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect::Policy,
};

pub(crate) const MAX_BODY: usize = 2 * 1024 * 1024;

/// Browser user agent, matching `fetch.py`'s Safari impersonation so bot-guarded sites (Reddit)
/// serve the same page a real browser gets instead of a reduced shell.
pub(crate) const BROWSER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

#[derive(Debug)]
pub(crate) struct Failure {
    pub(crate) code: &'static str,
    pub(crate) status: Option<StatusCode>,
}

impl Failure {
    pub(crate) fn new(code: &'static str) -> Self {
        Self { code, status: None }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.code)?;
        if let Some(status) = self.status {
            write!(formatter, " (HTTP {})", status.as_u16())?;
        }
        Ok(())
    }
}

impl Error for Failure {}

pub(crate) fn http_url(raw: &str) -> Result<Url, Failure> {
    let url = Url::parse(raw).map_err(|_| Failure::new("INVALID_URL"))?;
    if is_http_url(&url) {
        Ok(url)
    } else {
        Err(Failure::new("INVALID_URL"))
    }
}

fn is_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_public_url(url: &Url) -> bool {
    is_http_url(url)
        && match url.host() {
            Some(url::Host::Ipv4(ip)) => public_ip(ip.into()),
            Some(url::Host::Ipv6(ip)) => public_ip(ip.into()),
            Some(url::Host::Domain(_)) => true,
            None => false,
        }
}

pub(crate) fn public_url(raw: &str) -> Result<Url, Failure> {
    let url = http_url(raw)?;
    if is_public_url(&url) {
        Ok(url)
    } else {
        Err(Failure::new("FETCH_TARGET_BLOCKED"))
    }
}

fn public_ip(ip: IpAddr) -> bool {
    static DENY: LazyLock<Vec<IpNet>> = LazyLock::new(|| {
        [
            "0.0.0.0/8",
            "10.0.0.0/8",
            "100.64.0.0/10",
            "127.0.0.0/8",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.0.0.0/24",
            "192.0.2.0/24",
            "192.88.99.0/24",
            "192.168.0.0/16",
            "198.18.0.0/15",
            "198.51.100.0/24",
            "203.0.113.0/24",
            "224.0.0.0/3",
            "2001::/23",
            "2001:db8::/32",
            "2002::/16",
            "3fff::/20",
        ]
        .iter()
        .map(|network| network.parse().expect("valid network prefix"))
        .collect()
    });
    let global_unicast = match ip {
        IpAddr::V4(_) => true,
        IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000,
    };
    global_unicast && !DENY.iter().any(|network| network.contains(&ip))
}

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let address = (name.as_str(), 0);
            let results: Vec<SocketAddr> = tokio::net::lookup_host(address)
                .await?
                .filter(|address| public_ip(address.ip()))
                .collect();
            if results.is_empty() {
                return Err(Box::<dyn Error + Send + Sync>::from("FETCH_TARGET_BLOCKED"));
            }
            Ok(Box::new(results.into_iter()) as Addrs)
        })
    }
}

pub(crate) fn client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(22))
        .user_agent(BROWSER_AGENT)
}

pub(crate) fn public_client() -> Result<Client, reqwest::Error> {
    public_client_for(is_public_url)
}

pub(crate) fn public_client_for(allowed: fn(&Url) -> bool) -> Result<Client, reqwest::Error> {
    let redirects = Policy::limited(5);
    client_builder()
        .dns_resolver(Arc::new(PublicDns))
        .redirect(Policy::custom(move |attempt| {
            if allowed(attempt.url()) {
                redirects.redirect(attempt)
            } else {
                attempt.stop()
            }
        }))
        .build()
}

pub(crate) fn check_status(response: &Response, code: &'static str) -> Result<(), Failure> {
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        Err(Failure {
            code,
            status: Some(status),
        })
    }
}

pub(crate) async fn bytes(mut response: Response) -> Result<Vec<u8>, Failure> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY as u64)
    {
        return Err(Failure::new("UPSTREAM_BODY_TOO_LARGE"));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| Failure::new("UPSTREAM_BODY_READ_FAILED"))?
    {
        if chunk.len() > MAX_BODY - body.len() {
            return Err(Failure::new("UPSTREAM_BODY_TOO_LARGE"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Read at most `limit` bytes and keep the prefix, like `fetch.py`'s `MAX_BYTES` handling: a page
/// larger than the cap still renders from its prefix instead of failing the whole fetch. A split
/// trailing UTF-8 character is tolerated by the decoder.
pub(crate) async fn bytes_truncated(
    mut response: Response,
    limit: usize,
) -> Result<Vec<u8>, Failure> {
    let mut body = Vec::new();
    while body.len() < limit {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Failure::new("UPSTREAM_BODY_READ_FAILED"))?
        else {
            break;
        };
        let remaining = limit - body.len();
        body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_fetch_excludes_local_and_special_addresses() {
        for address in [
            "http://127.0.0.1",
            "http://169.254.169.254",
            "http://100.64.0.1",
            "http://[::ffff:127.0.0.1]",
            "http://192.168.1.1",
            "http://[fd12::1]",
            "http://[3fff::1]",
            "http://name:pass@example.com",
            "file:///etc/passwd",
        ] {
            assert!(public_url(address).is_err(), "{address}");
        }
        for address in [
            "https://example.org",
            "https://1.1.1.1",
            "https://[2606:4700::1111]",
        ] {
            assert!(public_url(address).is_ok(), "{address}");
        }
    }
}
