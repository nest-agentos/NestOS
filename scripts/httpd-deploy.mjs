import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLaunch, readLaunchReceipt, launcherAlive, launchFailure, pause, requestFingerprint} from './httpd-launch-state.mjs';
import {launcherCommand} from './httpd-launcher.mjs';
import {launchHealth} from './httpd-launch-health.mjs';

async function coldStart(root, state, version, operationId, timeoutMs) {
    const entry = fileURLToPath(new URL('./httpd.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry, 'deploy-start', version, operationId, requestFingerprint(state ?? null)], {
        cwd: root, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    let code;
    child.on('message', message => {code = message?.code ?? 'HTTPD_LAUNCHER_EXITED';});
    child.once('error', error => {code = error.code ?? 'HTTPD_LAUNCHER_START_FAILED';});
    child.once('exit', () => {code ??= 'HTTPD_LAUNCHER_EXITED';});
    const deadline = Date.now() + timeoutMs + 20000;
    try {
        do {
            const current = await readLaunch(root, 'release');
            const receipt = await readLaunchReceipt(root, 'release', operationId, current);
            if (receipt) {
                if (receipt.result !== 'success') throw launchFailure(receipt.code ?? 'HTTPD_HEALTH_FAILED');
                return;
            }
            if (code) throw launchFailure(code);
            await pause(100);
        } while (Date.now() < deadline);
        throw launchFailure('HTTPD_DEPLOY_START_PENDING');
    } finally {
        if (child.connected) child.disconnect();
        child.unref();
    }
}

async function verifyHealth(health, version, report, wait) {
    const delays = [0, 250, 500, 1000];
    for (const [index, delay] of delays.entries()) {
        if (delay) await wait(delay);
        let detail;
        if (await health(version, failure => {detail = failure;})) return;
        report('probe-failed', {attempt: index + 1, code: 'HTTPD_HEALTH_PROBE_FAILED', ...detail});
    }
    throw launchFailure('HTTPD_HEALTH_CHECK_FAILED');
}

async function preflight(ports, report) {
    const state = await ports.read();
    const running = await ports.alive(state);
    const health = ports.health(state ?? {args: []});
    if (running) {
        if (!state.currentRelease || state.desiredState !== 'running') throw launchFailure('HTTPD_HEALTH_CHECK_FAILED');
        await verifyHealth(health, state.currentRelease, report, ports.pause);
    }
    return {state, running, health};
}

export async function deployHttpd(root, releases, args, build, overrides = {}) {
    const ports = {read: () => readLaunch(root, 'release'), alive: launcherAlive, pause, health: state => launchHealth(root, state.args, 'release'),
        start: (state, version, id, timeout) => coldStart(root, state, version, id, timeout),
        switch: values => launcherCommand(root, releases, 'switch', values), log: row => console.log('[HTTPDeploy]', JSON.stringify(row)), ...overrides};
    if (args.some(arg => arg !== '--no-cache')) throw launchFailure('HTTPD_DEPLOY_INVALID_OPTIONS');
    const operationId = randomUUID(), started = Date.now(); let stage = 'preflight';
    const report = (result, fields = {}) => ports.log({operation: 'httpd.deploy', operationId, stage, result, durationMs: Date.now() - started, ...fields});
    try {
        report('started');
        const {state, running, health} = await preflight(ports, report);
        report('success', {version: state?.currentRelease, mode: running ? 'switch' : 'start'});
        stage = 'build'; report('started');
        const version = await build([...args, '--no-activate']); report('success', {version});
        if (running && version === state.currentRelease) {
            stage = 'health';
            const current = await ports.read();
            if (current?.serviceId !== state.serviceId || current.currentRelease !== version || current.desiredState !== 'running')
                throw launchFailure('HTTPD_VERSION_CHANGED');
            await verifyHealth(health, version, report, ports.pause);
            report('unchanged', {version}); return version;
        }
        stage = running ? 'switch' : 'start'; report('started', {version});
        if (running) await ports.switch([version, '--operation-id', operationId, '--expected-current', state.currentRelease, '--service-id', state.serviceId]);
        else await ports.start(state, version, operationId, health.timeoutMs ?? 120000);
        report('success', {version}); stage = 'health'; report('started', {version});
        await verifyHealth(health, version, report, ports.pause);
        report('success', {version}); return version;
    } catch (error) {report('failure', {code: error.code ?? 'HTTPD_DEPLOY_FAILED'}); throw error;}
}
