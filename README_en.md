# NestOS

**NestOS is a workspace where people and AI can work together on a project, from finding information and discussing options to running tasks and reviewing results.**

[中文](README.md) · [Project documentation](doc/README.md) · [Runtime architecture](doc/runtime-architecture.md)

## Coordinate projects from a Superadmin session

Open Superadmin in the HTTP workbench to ask about the projects, sessions, boards, schedules, and runs your account can access. From the conversation, you can propose a new session, start a Kanban decision discussion, launch a swarm, or schedule a supported task. Actions that require approval show a confirmation card. The receipt links back to the resulting session or run. [Superadmin workbench](doc/design/workbench-superadmin.md)

- **Kanban** turns approved decisions into tasks with dependencies and acceptance criteria. Boards track ownership, dispatch, artifacts, recurring work, and verification. Authorized software delivery plugins can handle Git worktrees, merges, builds, and deployments. [Kanban architecture](doc/design/kanban-architecture.md) · [Software delivery](doc/design/kanban-session-coordination.md)
- **Swarms** bring different roles together to discuss a topic and record evidence, disagreements, and conclusions on a shared blackboard. [Swarm lifecycle](doc/design/swarm-discussion-lifecycle.md)
- **Swarm orchestration** connects multiple discussion groups into a reviewable workflow. On a Node host with the workflow store, propose a run from Superadmin and review the target project, participants, models, and budget before launching it. Stages hand off evidence through blackboard snapshots and can pause at checkpoints for review and correction. [Propose a swarm workflow from Superadmin](doc/design/multi-swarm-task.md#总管会话的自然语言提案)

For example, propose a two-group review in Superadmin. One group collects evidence and the second independently reviews the risks. Then open a Kanban decision discussion from Superadmin, confirm the goal and acceptance criteria in that session, and return to Superadmin to check progress and see what still needs verification.

## Workbench features

| Feature | How it works |
| --- | --- |
| **Projects and documents** | Manage project files, notes, attachments, and conversations in the workbench. Write Markdown or MDX in a CodeMirror 6 editor, insert diagrams, formulas, and attachments, and ask AI about selected text in a document. [Document AI](doc/design/document-ai-chat.md) · [Editor](libraries/mdxeditor/) |
| **AI sessions and native harnesses** | Choose a model, Agent, or published Flow, reference authorized materials, and continue conversations on separate branches. Connect a Cells node to open and resume its Codex, Claude Code, or DSH sessions from the workbench. [Sessions](doc/llm-session-api.md) · [Remote harnesses](doc/design/remote-harness-connections.md) |
| **Workflows and tools** | Use Flows to combine models, tools, conditional routing, and human checkpoints. Run them from the UI or CLI. Tools, Skills, MCP, and external tool packages extend what agents can do under host and project permissions. [Flows](doc/llm-flow-api.md) · [Tools, Skills, and MCP](doc/design/tool-skill-mcp-capabilities.md) |
| **Remote files and execution** | Use Cells to mount authorized directories, sync project files, or run remote commands. The node owns native queues and execution receipts and can run inside a Firecracker microVM. A separate WebDAV integration provides file mounts. [Cells](tools/cells/README.md) · [Project sync](doc/design/project-sync.md) · [WebDAV](doc/webdav.md) |
| **Knowledge and content** | Archive and search email, collect materials with configurable scanners, and review source-backed knowledge in Digital Twin. Project Dream can surface reusable findings from authorized project materials and conversations. [Mail](libraries/mail/README.md) · [Scanners](doc/design/digital-twin-scanners.md) · [Project Dream](doc/design/dream.md) |
| **Learning and utilities** | Review cloze cards in notes or use the Anki Flow to generate decks. Image editing and interactive terminals are available on hosts that provide the required capabilities. [Anki Flow](doc/design/anki-flow.md) · [Image editing](doc/design/chat-image-editing.md) · [Terminal](libraries/terminal-ui/) |
| **Accounts and messaging channels** | Configure multiple users, module permissions, model quotas, and personal connections on the HTTP host. Once messaging is enabled and configured, a bound bot can access its assigned project and Agent. [Multi-user hosting](doc/design/multi-user-management.md) · [Messaging channels](doc/http-app.md#消息通道) |

## Quick start

### Run the HTTPS workbench from npm

Use Node.js 22.13 or later. Generating the initial certificates requires OpenSSL. These commands start the published [`nestos@0.5.4`](https://www.npmjs.com/package/nestos/v/0.5.4) package on your local machine.

```bash
npm install -g nestos@0.5.4
nestos init-certs --cert-host 127.0.0.1
nestos httpd --host 127.0.0.1
```

Trust the generated `ca.crt` and import `browser-client.p12` in your browser or system certificate settings. The import password is in `client-password.txt` in the generated directory. Open `https://127.0.0.1:2000` and select the client certificate. If you already have valid certificates, start the server directly. For access from another device, configure the certificate and listener for the address that device uses.

The npm package includes the HTTPS server and browser UI. The features above describe the source in this repository. npm features depend on the installed release. Model calls require a configured connection, and native remote execution requires a reachable, authorized Cells node. [HTTP host configuration](doc/http-app.md)

### Run from source

Use Node.js 22.13 or later and pnpm 10.20.0. These commands check out the development branch and install the workspace dependencies.

```bash
git clone --branch v5.3 https://github.com/nest-agentos/NestOS.git
cd NestOS
git submodule update --init --recursive -- libraries channel
pnpm install
pnpm dev
```

| Entry point | Command and runtime |
| --- | --- |
| **Browser-local mode** | `pnpm dev` starts the web development server. The workbench runs in the browser and stores data in IndexedDB. |
| **Tauri desktop app** | `pnpm tauri:dev`. Requires Rust and the platform-specific Tauri build dependencies. The desktop host provides local file and native process capabilities. |
| **HTTP development host** | `pnpm httpd:dev`. Uses HTTPS port 2001 by default. The Node host owns files, SQLite storage, and background execution. |
| **HTTP release** | Run `pnpm httpd:build` for the initial build and `pnpm httpd` to start the selected release. Use `pnpm httpd:redeploy` to update the managed service. |
| **CLI** | `pnpm cli help`. Run application commands and YAML/.flow definitions locally. Use `--connect` to run remote application commands against a running httpd. |

HTTP uses client certificates by default. The current source also supports optional HTTPS password sign-in for ordinary accounts on multi-user hosts. Administrators still use registered client certificates. See the host guides for native dependencies, certificates, data directories, and configuration. [HTTP host](doc/http-app.md) · [CLI connection mode](doc/http-mode.md) · [Desktop and minimal system](doc/minimal-system.md)

Validate the included [two-node workflow](apps/cli/examples/minimal-dag.yml) without model credentials. Relative paths passed to `pnpm cli` resolve from the CLI package directory.

```bash
pnpm cli validate -f examples/minimal-dag.yml --offline
```

## Architecture

| Directory | Responsibility |
| --- | --- |
| [apps/](apps/) | Web, Tauri, HTTP, and CLI entry points. The CLI and httpd share the Node host. |
| [ui/](ui/) and [shared/](shared/) | Native DOM workbench, editor adapters, shared types, application interfaces, and transport. HTTP uses AppBus, View RPC, and SSE. |
| [backend/](backend/) | Application composition, authorization, Sessions, Flows, model tasks, and tool adapters. NestOS consumes the independent libraries through public ports. |
| [libraries/](libraries/) | Independent libraries for Durable Kernel, VFS, storage drivers, model transports, the Cells client, Kanban, and editors. |
| [tools/](tools/), [mcp/](mcp/), and [channel/](channel/) | The Rust Cells node, Firecracker management, external tools and MCP integrations, and messaging channels. |

Sessions own conversation history and branches. Flows orchestrate tasks, and Durable Kernel persists Tasks, Effects, approvals, and receipts. Recovery looks up the original task and outcome. External actions with an unconfirmed outcome remain pending verification. VFS provides shared file, authorized view, and record interfaces backed by browser IndexedDB, local files and SQLite, or remote sources. [Runtime architecture](doc/runtime-architecture.md) · [Task recovery](doc/review/13-interaction-task-recovery.md) · [VFS](doc/design/VFS-design.md)

## Documentation and development

- The [documentation index](doc/README.md) and [package map](doc/pkgstructure.md) cover features, APIs, and implementation entry points.
- The [architecture and design review](doc/review/README.md) covers recovery, native harnesses, Cells, swarms, Kanban, and performance evidence.
- The [library and release guide](doc/design/npm-library-consumption.md) explains Git submodules, source development, snapshot builds, and independent npm releases.
- The [development guide](doc/agent-workflows.md) covers `pnpm typecheck`, `pnpm test`, `pnpm docs:check`, and performance checks.
- The [rename and migration guide](doc/nestos-rename.md) covers existing installs and data roots.

## License

[GNU General Public License v3.0](LICENSE)
