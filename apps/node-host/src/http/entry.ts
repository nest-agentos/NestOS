import {authMode, checkAuthMode, checkAuthRoot, authFailure} from './auth-root';
import {runAuthSetup} from './auth-setup';
import {traceHostCleanup, shutdownSignal, shutdownDeadline} from '../runtime/host-cleanup';
import { startHost } from './start-host';
import { mkdir, realpath, access } from 'node:fs/promises';
import path from 'node:path';
import { loadCertificates } from './certificates';
import {createUserCertificate} from './create-user-certificate';
import { createCertificates } from './create-certificates';
import {ensureStartupCertificates, protectCertificateDirectory, reportCertificateFiles} from './startup-certificates';
import { resolveHttpConfigDirectory, configurationFilePath, resolveDataRoot, resolveHttpDirectories } from '../runtime/profile';
import { options } from './options';
import {importLegacyUser} from './import-legacy-user';
import {canonical, within} from '../runtime/paths';

export async function runHttpHost(args = process.argv.slice(2), defaultStaticDir?: string, logMode = process.env.NESTOS_HTTPD_MODE ?? 'standalone', channelReleaseDir?: string): Promise<void> {
    const values = options(args);
    if (values.help) { console.log('NestOS HTTPS defaults: --host 0.0.0.0 --port 2000 --backlog 4096\n  Data root: --root > NESTOS_ROOT > nestos.json rootDir > <configDir>/data\n  Config: launch directory/nestos.json > $XDG_CONFIG_HOME/nestos/nestos.json or ~/.config/nestos/nestos.json\n  nestos.json: http.authMode / http.certDir / http.authDir / http.usersDir / http.mtls.clients (paths are config-relative; flags override)\n  --cert-dir <private directory> --init-certs --cert-host <IP or hostname>\n  --create-user-cert <userId> (issue a separate browser identity using the existing CA)\n  --import-legacy-root <old root> [--import-legacy-auth-dir <old auth>] (offline copy into admin; requires http.usersDir or --users-dir)\n  --auth-mode multi-user --users-dir <directory> (required in release)\n  --auth-mode single-user-dev --host 127.0.0.1 (development only)\n  --auth-setup init|plan|apply|check|rollback [--auth-mapping <file>] (offline)\n  --sidecar <directory> --static <UI directory> --audit-file <JSONL file> --auth-dir <private directory>'); return; }
    const input = await launchSettings(values, logMode, defaultStaticDir);
    if (await initialize(input)) return;
    const {root, settings, cwd} = input;
    const {usersDir, certDir, certificateClients} = settings;
    const mode = authMode(values['auth-mode'], settings.authMode);
    checkAuthMode({authMode: mode, logMode, host: values.host, usersDir});
    if (values['auth-setup'] !== undefined) {
        if (!usersDir) authFailure('HTTP_USERS_DIR_REQUIRED');
        const mapping = values['auth-mapping'] === undefined ? undefined : path.resolve(cwd, values['auth-mapping']);
        await runAuthSetup({root, usersDir, certDir, certificateClients, mapping}, values['auth-setup']);
        return;
    }
    if (usersDir) await checkAuthRoot({root, usersDir});
    await serve(input, mode, channelReleaseDir);
}

type Launch = Awaited<ReturnType<typeof launchSettings>>;

async function launchSettings(values: ReturnType<typeof options>, logMode: string, defaultStaticDir?: string) {
    const operations = [values['auth-setup'], values['init-certs'], values['create-user-cert'], values['import-legacy-root']];
    if (operations.filter(value => value !== undefined).length > 1 || (values['auth-mapping'] !== undefined && !values['auth-setup']))
        authFailure('HTTP_AUTH_MODE_CONFLICT');
    const cwd = process.env.INIT_CWD ?? process.cwd(), selected = resolveHttpConfigDirectory(cwd), config = selected.directory;
    console.log(`[HTTP] Config: ${configurationFilePath(config)} (${selected.source})`);
    const settings = await resolveHttpDirectories(config, cwd,
        {certDir: values['cert-dir'], authDir: values['auth-dir'], usersDir: values['users-dir']}, logMode);
    const root = await resolveDataRoot(config, cwd, values.root), sidecar = path.resolve(cwd, values.sidecar ?? path.join(root, '_meta'));
    const staticDir = values.static ? path.resolve(cwd, values.static) : defaultStaticDir;
    const certificateHosts = values['cert-host'] ?? (values.host === '0.0.0.0' || values.host === '::' ? '127.0.0.1' : values.host);
    await protectCertificateDirectory(settings.certDir, root, staticDir);
    if (settings.usersDir) await protectUsersDirectory(settings, staticDir);
    return {values, settings, root, sidecar, staticDir, certificateHosts, cwd, config, logMode};
}

async function protectUsersDirectory(settings: Awaited<ReturnType<typeof resolveHttpDirectories>>, staticDir?: string) {
    const [users, credentials, auth] = await Promise.all([settings.usersDir!, settings.certDir, settings.authDir].map(canonical));
    const web = staticDir ? await canonical(staticDir) : undefined;
    if (within(users, credentials) || within(users, auth) || web && (within(web, users) || within(users, web)))
        authFailure('HTTP_USERS_DIR_OVERLAP');
}

async function initialize({values, settings, root, cwd, config, certificateHosts}: Launch) {
    const {certDir, usersDir} = settings;
    if (values['import-legacy-root']) {
        if (!usersDir) throw new Error('Legacy import requires http.usersDir or --users-dir');
        await importLegacyUser({source: path.resolve(cwd, values['import-legacy-root']),
            sourceAuth: values['import-legacy-auth-dir'] ? path.resolve(cwd, values['import-legacy-auth-dir']) : undefined,
            root, usersDir,
            auditFile: path.resolve(cwd, values['audit-file'] ?? path.join(config, 'logs', 'http', 'user-import.jsonl'))});
        console.log('Legacy data copied into the admin bundle and shared configuration. Source data preserved.'); return true;
    }
    if (values['create-user-cert']) {
        const certificate = await createUserCertificate(certDir, values['create-user-cert']);
        console.log(`User: ${certificate.userId}\nSHA-256: ${certificate.fingerprint}\nBrowser identity: ${certificate.bundleFile}\nPassword file: ${certificate.passwordFile}`); return true;
    }
    if (values['init-certs']) {
        await createCertificates(certDir, certificateHosts.split(',').map(host => host.trim()));
        reportCertificateFiles(certDir); return true;
    }
    return false;
}

async function serve(input: Launch, mode: ReturnType<typeof authMode>, channelReleaseDir?: string) {
    const {values, cwd, config, logMode, root, sidecar, staticDir, certificateHosts} = input;
    const {certDir, authDir: authPath, certificateClients, editorSwap, usersDir, passwordLogin, passwordLoginPort,
        passwordLoginAddresses, sshVmmTargets, authorizationRedirectUri, strictPathChecks, channel} = input.settings;
    const backlog = validBacklog(values.backlog), port = validPort(values.port);
    if (!staticDir) throw new Error('Expected --static UI directory');
    await ensureStartupCertificates(certDir, certificateHosts);
    const auditFile = path.resolve(cwd, values['audit-file'] ?? path.join(config, 'logs', 'http', `httpd-${logMode}-audit.jsonl`));
    await mkdir(authPath, { recursive: true, mode: 0o700 });
    const authDir = await realpath(authPath);
    await access(path.join(staticDir, 'index.html')); await mkdir(root, { recursive: true }); await mkdir(sidecar, { recursive: true });
    const canonicalRoot = await realpath(root), canonicalSidecar = await realpath(sidecar);
    const canonicalCertificates = await realpath(certDir);
    protectPaths(canonicalRoot, canonicalSidecar, canonicalCertificates, auditFile);
    if (within(canonicalRoot, authDir) || within(await realpath(staticDir), authDir)) throw new Error('OAuth credentials must remain outside data and static roots');
    if (within(await realpath(staticDir), canonicalCertificates)) throw new Error('Certificates cannot reside within the static UI root');
    const certificates = await loadCertificates(certDir, certificateClients);
    const controller = new AbortController();
    const starting = startHost({ authMode: mode, signal: controller.signal, root: canonicalRoot, sidecar: canonicalSidecar, certificates, staticDir, auditFile, authDir, editorSwap, logMode, port, host: values.host, backlog, usersDir, passwordLogin, passwordLoginPort, passwordLoginAddresses, sshVmmTargets, authorizationRedirectUri, strictPathChecks, channel, channelReleaseDir });
    installShutdown(starting, controller);
    await starting;
}

function protectPaths(root: string, sidecar: string, certificates: string, log: string): void {
    if (within(root, sidecar) && sidecar !== path.join(root, '_meta')) throw new Error('Sidecar must be <root>/_meta or outside the VFS data root');
    if (within(root, certificates) || within(root, log)) throw new Error('Certificates and audit logs must remain outside the VFS data root');
}
function validPort(value: string): number {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected a port between 1 and 65535');
    return port;
}
function validBacklog(value: string): number {
    const backlog = Number(value);
    if (!Number.isInteger(backlog) || backlog < 1 || backlog > 2147483647) throw new Error('Expected backlog between 1 and 2147483647');
    return backlog;
}
function installShutdown(starting: ReturnType<typeof startHost>, controller: AbortController): void {
    let stopping = false;
    const stop = (signal: string) => {
        if (stopping) return; stopping = true; const operationId=shutdownSignal(signal);shutdownDeadline(operationId);controller.abort();
        void traceHostCleanup('host.close', async () => {const hosted = await starting; await hosted.close();},operationId).then(() => { process.exitCode = 0; }).catch(() => { process.exitCode = 1; });
    };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    void starting.then(hosted => hosted.server.on('error', () => stop('SERVER_ERROR'))).catch(() => {});
}
