use crate::{files, mcp};
use anyhow::{Result, ensure};
use axum::{Router, extract::DefaultBodyLimit, routing::any};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use rustls::{
    RootCertStore, ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    server::WebPkiClientVerifier,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::Semaphore,
    time::timeout,
};
use tokio_rustls::TlsAcceptor;
use tokio_vsock::{VMADDR_CID_ANY, VsockAddr, VsockListener};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    port: u32,
    ready_tcp_port: Option<u16>,
    cert: PathBuf,
    key: PathBuf,
    client_ca: PathBuf,
    clients: Vec<String>,
    sources: HashMap<String, Source>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    root: PathBuf,
    device: u64,
    inode: u64,
}

pub async fn serve(path: &str) -> Result<()> {
    let config: Config = serde_json::from_slice(&std::fs::read(path)?)?;
    ensure!(config.port >= 1024, "invalid guest port");
    let acceptor = TlsAcceptor::from(Arc::new(tls(&config)?));
    let pins = Arc::new(client_pins(config.clients)?);
    let state = Arc::new(mcp::State::new(roots(config.sources)?));
    let router = Router::new()
        .route("/mcp", any(mcp::handle))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .with_state(state);
    let listener = VsockListener::bind(VsockAddr::new(VMADDR_CID_ANY, config.port))?;
    if let Some(port) = config.ready_tcp_port {
        let probe = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        tokio::spawn(async move { while probe.accept().await.is_ok() {} });
    }
    eprintln!("operation=codemcp.start stage=ready result=success code=OK");
    let connections = Arc::new(Semaphore::new(24));
    loop {
        let (stream, _) = listener.accept().await?;
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let (acceptor, pins, router) = (acceptor.clone(), pins.clone(), router.clone());
        tokio::spawn(async move {
            let _permit = permit;
            serve_connection(stream, acceptor, pins, router).await;
        });
    }
}

fn client_pins(clients: Vec<String>) -> Result<HashSet<String>> {
    ensure!(
        !clients.is_empty()
            && clients.iter().all(|pin| pin.len() == 64
                && pin
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())),
        "invalid client certificate pin"
    );
    Ok(clients.into_iter().collect())
}

async fn serve_connection(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    acceptor: TlsAcceptor,
    pins: Arc<HashSet<String>>,
    router: Router,
) {
    let started = std::time::Instant::now();
    let result = timeout(Duration::from_secs(5), acceptor.accept(stream)).await;
    let connection = uuid::Uuid::new_v4();
    let Ok(Ok(tls)) = result else {
        return auth_log(connection, "TLS_CLIENT_AUTH_FAILED", started);
    };
    let fingerprint = tls
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|certs| certs.first())
        .map(|cert| format!("{:x}", Sha256::digest(cert.as_ref())));
    if !fingerprint.is_some_and(|fingerprint| pins.contains(&fingerprint)) {
        return auth_log(connection, "TLS_CLIENT_PIN_FAILED", started);
    }
    let service = TowerToHyperService::new(router);
    let mut http = hyper::server::conn::http1::Builder::new();
    http.keep_alive(false)
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5));
    let _ = timeout(
        Duration::from_secs(30),
        http.serve_connection(TokioIo::new(tls), service),
    )
    .await;
}

fn auth_log(connection: uuid::Uuid, code: &str, started: std::time::Instant) {
    eprintln!(
        "operation=codemcp.authenticate stage=tls result=denied requestId={connection} code={code} durationMs={}",
        started.elapsed().as_millis()
    );
}

fn tls(config: &Config) -> Result<ServerConfig> {
    let mut roots = RootCertStore::empty();
    for certificate in CertificateDer::pem_file_iter(&config.client_ca)? {
        roots.add(certificate?)?;
    }
    // Ring provides the standard TLS 1.3 suites used by the NestOS gateway.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier =
        WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider.clone()).build()?;
    let chain = CertificateDer::pem_file_iter(&config.cert)?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(&config.key)?;
    Ok(ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_client_cert_verifier(verifier)
        .with_single_cert(chain, key)?)
}

fn roots(sources: HashMap<String, Source>) -> Result<HashMap<String, Arc<File>>> {
    ensure!(
        (1..=64).contains(&sources.len()),
        "invalid number of project sources"
    );
    let mut paths = Vec::new();
    let mut roots = HashMap::new();
    let mut identities = HashSet::new();
    for (id, source) in sources {
        ensure!(mcp::identifier(&id), "invalid source identity");
        let path = source.root.canonicalize()?;
        ensure!(
            path == source.root,
            "project root must be a canonical directory"
        );
        ensure!(
            !paths
                .iter()
                .any(|other: &PathBuf| path.starts_with(other) || other.starts_with(&path)),
            "overlapping project roots"
        );
        let root = files::root(&path, source.device, source.inode)?;
        ensure!(
            identities.insert((source.device, source.inode)),
            "aliased project roots"
        );
        paths.push(path);
        roots.insert(id, Arc::new(root));
    }
    Ok(roots)
}
