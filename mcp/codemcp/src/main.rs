mod broker;
mod files;
mod mcp;
mod server;

use anyhow::{Context, Result, bail};

#[tokio::main]
async fn main() -> Result<()> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [command, path] if command == "serve" => server::serve(path).await,
        [command, path, port] if command == "broker" => {
            broker::serve(path, port.parse().context("invalid guest port")?).await
        }
        _ => bail!("usage: codemcp serve CONFIG | codemcp broker FIRECRACKER_SOCKET PORT"),
    }
}
