import {execFile} from 'node:child_process';
import type {CodeMcpAuditEvent, CodeMcpVmmAction, CodeMcpVmmCommand, CodeMcpVmmReceipt, CodeMcpVmmView} from '@nestos/app-contracts';
import type {AuditPort} from '../logging/audit-log';
import {CodeMcpError, type CodeMcpStore} from './store';

const unit = 'firecracker-workload@cell-cmcp.service';
const states = ['active', 'inactive', 'activating', 'deactivating', 'failed'] as const;
type AuditInput = Omit<CodeMcpAuditEvent, 'sequence' | 'time'>;
type VmmState = Pick<CodeMcpVmmView, 'state' | 'busy' | 'code'> & {invocation?: string};
export interface CodeMcpVmmDriver {
    inspect(): Promise<VmmState>;
    change(action: CodeMcpVmmAction, signal: AbortSignal): Promise<void>;
}

export class CodeMcpVmm {
    private readonly lifetime = new AbortController();
    private task?: Promise<void>;
    constructor(private readonly store: CodeMcpStore, private readonly audit: AuditPort,
        private readonly enabled: boolean, private readonly driver: CodeMcpVmmDriver = systemd) {}

    recover() {
        const operation = this.store.vmmOperation();
        if (operation?.state === 'running') this.finish(operation.operationId, 'unknown', 'VMM_HOST_INTERRUPTED');
    }
    async close() {this.lifetime.abort(); await this.task;}
    async view(id?: string): Promise<CodeMcpVmmView> {
        const operation = this.store.vmmOperation(id);
        const target = await this.driver.inspect();
        return {state: target.state, busy: target.busy || this.store.vmmOperation()?.state === 'running',
            code: target.code ?? (this.enabled ? undefined : 'VMM_CONTROL_DISABLED'), canControl: this.enabled && target.state !== 'unavailable', operation};
    }
    async submit(command: CodeMcpVmmCommand, audit: AuditInput, authorize: () => Promise<boolean>) {
        if (this.store.vmmOperation(command.operationId)) return this.store.startVmm(command, audit).receipt;
        if (!this.enabled) throw new CodeMcpError(403, 'VMM_CONTROL_DISABLED');
        const before = await this.driver.inspect();
        if (before.state === 'unavailable') throw new CodeMcpError(503, before.code ?? 'VMM_UNAVAILABLE');
        if (before.busy) throw new CodeMcpError(409, 'VMM_OPERATION_IN_PROGRESS');
        if (!await authorize()) throw new CodeMcpError(403, 'ADMIN_REQUIRED');
        if (this.lifetime.signal.aborted) throw new CodeMcpError(503, 'VMM_HOST_INTERRUPTED');
        const {receipt, created} = this.store.startVmm(command, audit);
        if (created) {
            this.audit.write({event: 'codemcp.vmm', ...audit, operationId: command.operationId, stage: 'admission', result: 'accepted', code: receipt.code});
            this.task = this.execute(command, before).catch(() => this.audit.write({event: 'codemcp.vmm', operation: 'vmm.' + command.action,
                operationId: command.operationId, stage: 'persist', result: 'unknown', code: 'VMM_RECEIPT_UNAVAILABLE', durationMs: Date.now() - receipt.startedAt}));
        }
        return receipt;
    }
    private async execute(command: CodeMcpVmmCommand, before: VmmState) {
        let outcome: Exclude<CodeMcpVmmReceipt['state'], 'running'> = 'succeeded', code = 'OK';
        try {
            await this.driver.change(command.action, this.lifetime.signal);
            const after = await this.driver.inspect();
            if (!matches(command.action, before, after)) {outcome = 'unknown'; code = 'VMM_STATE_UNCONFIRMED';}
        } catch (error) {
            code = error instanceof CodeMcpError ? error.code : 'VMM_COMMAND_FAILED';
            outcome = ['VMM_TIMEOUT', 'VMM_HOST_INTERRUPTED'].includes(code) ? 'unknown' : 'failed';
        }
        this.finish(command.operationId, outcome, code);
    }
    private finish(operationId: string, state: Exclude<CodeMcpVmmReceipt['state'], 'running'>, code: string) {
        const event = this.store.finishVmm(operationId, state, code);
        if (event) this.audit.write({event: 'codemcp.vmm', ...event, remoteAddress: event.ip, operationId});
    }
}

function matches(action: CodeMcpVmmAction, before: VmmState, after: VmmState) {
    if (after.busy) return false;
    if (action === 'stop') return after.state === 'inactive';
    if (after.state !== 'active') return false;
    if (action === 'restart' && before.state === 'active') return Boolean(before.invocation && after.invocation && before.invocation !== after.invocation);
    return true;
}

const systemd: CodeMcpVmmDriver = {
    async inspect() {
        const stdout = await systemctl(['show', '--property=LoadState,ActiveState,InvocationID,Job', unit], 1500).catch(() => undefined);
        if (!stdout) return {state: 'unavailable', busy: false, code: 'VMM_STATUS_UNAVAILABLE'};
        const properties = new URLSearchParams(stdout.trim().split('\n').filter(line => line.includes('=')).join('&'));
        const state = states.find(value => value === properties.get('ActiveState'));
        if (properties.get('LoadState') !== 'loaded' || !state) return {state: 'unavailable', busy: false, code: 'VMM_UNIT_UNAVAILABLE'};
        const job = properties.get('Job'), invocation = properties.get('InvocationID') ?? '';
        return {state, busy: state === 'activating' || state === 'deactivating' || Boolean(job && job !== '0'),
            invocation: /^[0-9a-f]{32}$/.test(invocation) ? invocation : undefined};
    },
    async change(action, signal) {
        await systemctl(['--no-ask-password', '--job-mode=fail', action, unit], 520_000, signal);
    },
};

function systemctl(args: string[], timeout: number, signal?: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
        execFile('/usr/bin/systemctl', args, {signal, timeout, maxBuffer: 8192, env: {PATH: '/usr/bin:/bin', LC_ALL: 'C'}}, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            if (signal?.aborted) return reject(new CodeMcpError(503, 'VMM_HOST_INTERRUPTED'));
            if (error.killed) return reject(new CodeMcpError(504, 'VMM_TIMEOUT'));
            if (/access denied|authentication required|permission denied/i.test(stderr)) return reject(new CodeMcpError(403, 'VMM_CONTROL_DENIED'));
            reject(new CodeMcpError(502, 'VMM_COMMAND_FAILED'));
        });
    });
}
