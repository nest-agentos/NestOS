import {spawnSync} from 'node:child_process';
import {lifecycleLog} from './httpd-process.mjs';

const unit = 'firecracker-server.service';
const gatewayUnit = 'nestos-agentcore-gateway.service';
const localCellsUnit = 'nestos-cells-local.service';

function failure(code) {
    return Object.assign(new Error(code), {code});
}

function runCommand(command, args, privileged = false) {
    if (privileged && process.getuid() !== 0) {
        args = ['-n', '--', command, ...args];
        command = 'sudo';
    }
    const result = spawnSync(command, args, {timeout: args.includes(gatewayUnit) ? 15000 : args.includes('--no-block') || args.includes(unit) ? 2000 : undefined, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe']});
    if (result.error) throw result.error;
    if (result.status === 0) return result.stdout;
    const sudoError = /^sudo: (?:a (?:password|terminal) is required|.*is not (?:allowed|in the sudoers file))/m.test(result.stderr);
    if (sudoError) throw failure('SUDO_AUTHORIZATION_REQUIRED');
    const cliCode = result.stderr.match(/^Error: ([A-Z][A-Z0-9_]{2,63})\b/m)?.[1];
    throw failure(cliCode ?? result.signal ?? `EXIT_${result.status}`);
}

function step(operationId, stage, hint, run) {
    const started = Date.now();
    try {
        const {code, value} = run();
        lifecycleLog({operationId, stage, result: 'success', code, durationMs: Date.now() - started});
        return value;
    } catch (error) {
        const code = error.code ?? 'HTTPD_FIRECRACKER_FAILED';
        lifecycleLog({operationId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw Object.assign(new Error(`${stage}: ${code}. ${hint}`), {code});
    }
}

function serverStatus(output) {
    const load = output.match(/^LoadState=(\S+)$/m)?.[1];
    const active = output.match(/^ActiveState=(\S+)$/m)?.[1];
    if (load === 'not-found') return {code: 'UNIT_NOT_FOUND'};
    if (load !== 'loaded' || !active) throw failure(load ? `UNIT_${load.replaceAll('-', '_').toUpperCase()}` : 'INVALID_UNIT_STATUS');
    return {value: active, code: active === 'active' ? 'UNIT_ACTIVE' : 'UNIT_START_REQUIRED'};
}

export function prepareRestartLocalCells(operationId, run = runCommand) {
    const hint = `Inspect systemctl status ${localCellsUnit} and journalctl -u ${localCellsUnit}.`;
    const status = () => serverStatus(run('systemctl', ['show', '--property=LoadState,ActiveState', localCellsUnit]));
    const active = step(operationId, 'cells.local.status', hint, status);
    if (!active || active === 'active') return;
    step(operationId, 'cells.local.start', hint, () => {
        run('systemctl', ['start', localCellsUnit], true);
        if (status().value !== 'active') throw failure('CELLS_LOCAL_NOT_ACTIVE');
        return {code: 'UNIT_STARTED'};
    });
}

export function prepareManagedHost(operationId, run = runCommand) {
    const hint = 'Check firecracker-server.service in Cells management.';
    try {
        const needed = step(operationId, 'firecracker.server.status', hint, () => {
            const output = run('systemctl', ['show', '--property=LoadState,ActiveState,UnitFileState', unit]);
            const status = serverStatus(output);
            if (!['inactive', 'failed'].includes(status.value)) return {code: status.code};
            if (!/^UnitFileState=enabled(?:-runtime)?$/m.test(output)) return {code:'UNIT_AUTOSTART_DISABLED'};
            return {code:status.code, value:true};
        });
        if (needed) step(operationId, 'firecracker.server.start', hint, () => {
            run('systemctl', ['--no-block', 'start', unit], true);
            return {code:'UNIT_START_QUEUED'};
        });
    } catch {
        // The admin UI must remain available for diagnosis and recovery.
    }
}

export function prepareAgentGateway(operationId, run = runCommand) {
    const hint = `Inspect systemctl status ${gatewayUnit} and journalctl -u ${gatewayUnit}.`;
    const status = () => {
        const output = run('systemctl', ['show', '--property=LoadState,ActiveState,ExecStart', gatewayUnit]);
        const details = serverStatus(output);
        if (details.value && !/^ExecStart=\{ path=\S+\/agentgw ;/m.test(output)) {
            throw failure('AGENTGW_UNIT_MIGRATION_REQUIRED');
        }
        return details;
    };
    const active = step(operationId, 'agentgw.status', hint, status);
    if (!active || active === 'active') return;
    step(operationId, 'agentgw.start', hint, () => {
        run('systemctl', ['start', gatewayUnit], true);
        if (status().value !== 'active') throw failure('AGENTGW_NOT_READY');
        return {code: 'AGENTGW_READY'};
    });
}
