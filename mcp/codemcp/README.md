# CodeMCP

CodeMCP is a read-only Rust MCP service for scoped source trees in a Linux guest. It provides `read_file`, `list_directory`, and literal `search_files` over stateful MCP JSON requests. NestOS owns client identity, project grants, request forwarding and audit logs.

The guest listens on a fixed vsock port. TLS 1.3 authenticates the gateway against a private client CA and exact client leaf certificate fingerprints. The gateway authenticates the guest certificate and hostname. Separate projects use pinned directory handles and independently bound MCP sessions.

## Build and deployment

Run `cargo build --locked --release` and `cargo test --locked`. The guest uses `codemcp serve CONFIG`. The host-side fixed-port broker uses `codemcp broker FIRECRACKER_SOCKET PORT` with one systemd activation socket. The [deployment examples](deploy) configure the guest, broker and optional fixed-unit systemd control. Each deployment needs a dedicated guest and project sources, certificate chain and service accounts. The [NestOS repository](https://github.com/nest-agentos/NestOS) contains the host gateway, settings screens and the Firecracker integration tests.

The guest configuration contains the vsock port, its certificate and private key, the client CA, a list of SHA-256 fingerprints over the allowed client DER certificates, and source definitions (`root`, `device`, `inode`). Prepare those directories before starting the guest service. Write tools, shell execution, Git tools and SSE are outside the current implementation.

To use the Firecracker managed workload runner, set `ready_tcp_port` to the configured readiness port. CodeMCP opens that port on guest loopback after initializing its sources, TLS and vsock listener. It accepts TCP connections solely as a readiness signal.
