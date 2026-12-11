import {execFile} from 'node:child_process';
import {join} from 'node:path';
import type {HostExtensionAction, HostExtensionReceipt, HostExtensionView} from '@nestos/app-contracts';
import type {AuditPort} from '../logging/audit-log';
import {acquireHostLock} from '../storage/host-lock';
import {ExtensionError, extensionId, operationId as operationSchema, readBundle, sha256} from './bundle';
import {ExtensionStorage, type ExtensionEntry} from './storage';
import {ExtensionModule} from './module';

type Action = HostExtensionReceipt['action'];
export type ResourceControl = (id: string, action: 'check' | 'purge') => Promise<void>;

export class HostExtensions {
    private readonly modules = new Map<string, ExtensionModule>();
    private readonly starting = new Map<string, Promise<ExtensionModule>>();
    private readonly failures = new Map<string, string>();
    private serial: Promise<unknown> = Promise.resolve();
    private closed = false;
    private constructor(readonly storage: ExtensionStorage, private readonly audit: AuditPort, private readonly users: () => Promise<string[]>,
        private readonly resources: ResourceControl, private readonly release: () => void) {}

    static async open(authDir: string, audit: AuditPort, users: () => Promise<string[]>, resourceControl = controlResources) {
        const storage = new ExtensionStorage(join(authDir, 'host-extensions'));
        await storage.initialize();
        const release = await acquireHostLock(join(storage.root, 'lock'));
        const host = new HostExtensions(storage, audit, users, resourceControl, release);
        try {
            const entries = await storage.entries();
            for (const entry of entries.filter(entry => entry.state === 'enabled')) void host.start(entry).catch(() => {});
            return host;
        } catch (error) {release(); throw error;}
    }
    async close() {
        this.closed = true;
        try {
            await this.serial;
            await Promise.allSettled(this.starting.values());
            const results = await Promise.allSettled([...this.modules.values()].map(module => module.close()));
            this.modules.clear();
            const failed = results.find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
        } finally {this.release();}
    }
    list(): Promise<HostExtensionView[]> {
        return this.storage.entries().then(entries => Promise.all(entries.map(entry => this.project(entry))));
    }
    private async project(entry: ExtensionEntry): Promise<HostExtensionView> {
        const bundle = await this.storage.installed(entry).catch(() => undefined);
        return {id: entry.id, title: bundle?.title ?? entry.id, version: bundle?.version ?? '', sha256: entry.sha256, state: entry.state,
            ready: entry.state === 'enabled' && !!this.modules.get(entry.id)?.alive, code: bundle ? this.failures.get(entry.id) : 'EXTENSION_CONTENT_CHANGED',
            pages: entry.state === 'enabled' ? bundle?.pages.map(({id, title}) => ({id, title})) ?? [] : []};
    }
    install(operationId: string, bytes: Buffer, authorize: () => Promise<boolean>) {
        if (!operationSchema.safeParse(operationId).success) throw new ExtensionError(400, 'EXTENSION_OPERATION_ID_INVALID');
        const bundle = readBundle(bytes), digest = sha256(bytes);
        return this.operation(operationId, bundle.id, 'import', digest, authorize, async () => {
            const approval = await this.storage.approval(bundle.id, digest);
            const existing = await this.storage.entry(bundle.id);
            if (existing?.state === 'removing') throw new ExtensionError(409, 'EXTENSION_REMOVE_PENDING');
            if (existing?.sha256 === digest) return;
            if (existing?.state === 'enabled') throw new ExtensionError(409, 'EXTENSION_DISABLE_BEFORE_UPDATE');
            if (existing && existing.managed !== Boolean(approval.managed)) throw new ExtensionError(409, 'EXTENSION_RESOURCE_SCOPE_CHANGED');
            if (approval.managed) await this.resources(bundle.id, 'check');
            if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
            if (existing) return this.storage.replace(existing, bundle, bytes, digest, operationId);
            await this.storage.install(bundle, bytes, digest, approval, operationId);
        });
    }
    control(operationId: string, id: string, action: HostExtensionAction, authorize: () => Promise<boolean>) {
        if (!extensionId.safeParse(id).success || !operationSchema.safeParse(operationId).success)
            throw new ExtensionError(400, 'EXTENSION_OPERATION_INVALID');
        return this.operation(operationId, id, action, id, authorize, async () => {
            const entry = await this.storage.entry(id);
            if (!entry) {
                if (action === 'remove') return this.storage.finishRemoval(id);
                throw new ExtensionError(404, 'EXTENSION_NOT_INSTALLED');
            }
            if (entry.state === 'removing' && action !== 'remove') throw new ExtensionError(409, 'EXTENSION_REMOVE_PENDING');
            if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
            if (action === 'enable') return this.enable(entry, authorize);
            await this.storage.setState(entry, action === 'remove' ? 'removing' : 'disabled');
            await this.stop(id);
            if (action === 'remove') {
                if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
                if (entry.managed) await this.resources(id, 'purge');
                await this.storage.remove(id);
                this.failures.delete(id);
            }
        });
    }
    async page(id: string) {
        const entry = await this.active(id);
        return this.storage.installed(entry);
    }
    async invoke(id: string, method: 'GET' | 'POST', resource: string, body: Buffer, ip: string, authorize: () => Promise<boolean>) {
        const entry = await this.active(id), module = await this.start(entry);
        if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
        await this.active(id);
        return module.invoke({method, resource, body, ip, authorize});
    }
    private async active(id: string) {
        const entry = await this.storage.entry(id);
        if (!entry || entry.state !== 'enabled' || this.closed) throw new ExtensionError(404, 'EXTENSION_NOT_ENABLED');
        return entry;
    }
    private async enable(entry: ExtensionEntry, authorize: () => Promise<boolean>) {
        await this.storage.approval(entry.id, entry.sha256);
        if (entry.managed) await this.resources(entry.id, 'check');
        if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
        await this.storage.prepareState(entry);
        const updated = await this.storage.setState(entry, 'enabled');
        try {await this.start(updated);}
        catch (error) {await this.storage.setState(updated, entry.state); throw error;}
    }
    private start(entry: ExtensionEntry): Promise<ExtensionModule> {
        const current = this.modules.get(entry.id);
        if (current?.alive) return Promise.resolve(current);
        const pending = this.starting.get(entry.id);
        if (pending) return pending;
        const task = this.launch(entry).finally(() => this.starting.delete(entry.id));
        this.starting.set(entry.id, task);
        return task;
    }
    private async launch(entry: ExtensionEntry) {
        const started = performance.now();
        try {
            const previous = this.modules.get(entry.id);
            if (previous) await previous.close();
            await this.active(entry.id);
            await this.storage.approval(entry.id, entry.sha256);
            const bundle = await this.storage.installed(entry);
            const module = await ExtensionModule.start(this.storage.directory(entry.id), bundle, this.users);
            this.modules.set(entry.id, module);
            this.failures.delete(entry.id);
            this.report(entry.id, 'activate', 'success', 'OK', started);
            return module;
        } catch (error) {
            const code = errorCode(error);
            this.failures.set(entry.id, code);
            this.report(entry.id, 'activate', 'failure', code, started);
            throw error;
        }
    }
    private async stop(id: string) {
        await this.starting.get(id)?.catch(() => {});
        await this.modules.get(id)?.close();
        this.modules.delete(id);
    }
    private operation(operationId: string, id: string, action: Action, input: string, authorize: () => Promise<boolean>, run: () => Promise<void>) {
        const work = this.serial.then(() => this.mutate(operationId, id, action, input, authorize, run));
        this.serial = work.catch(() => {});
        return work;
    }
    private async mutate(operationId: string, id: string, action: Action, input: string, authorize: () => Promise<boolean>, run: () => Promise<void>) {
        if (this.closed) throw new ExtensionError(503, 'EXTENSION_HOST_STOPPED');
        if (!await authorize()) throw new ExtensionError(403, 'ADMIN_REQUIRED');
        const fingerprint = sha256(JSON.stringify([id, action, input]));
        const prior = await this.storage.receipt(operationId);
        if (prior && prior.fingerprint !== fingerprint) throw new ExtensionError(409, 'EXTENSION_OPERATION_ID_CONFLICT');
        if (prior) return prior.receipt;
        const started = performance.now();
        const receipt: HostExtensionReceipt = {operationId, id, action, result: 'succeeded', code: 'OK'};
        try {await run();}
        catch (error) {receipt.result = 'failed'; receipt.code = errorCode(error);}
        await this.storage.record({fingerprint, receipt});
        this.report(id, action, receipt.result, receipt.code, started, operationId);
        return receipt;
    }
    private report(id: string, operation: string, result: string, code: string, started: number, operationId?: string) {
        this.audit.write({event: 'extension.lifecycle', targetId: id, operation: 'extension.' + operation, stage: 'receipt', result, code, operationId,
            durationMs: Math.round(performance.now() - started)});
    }
}
function errorCode(error: unknown) {return error instanceof ExtensionError ? error.code : 'EXTENSION_OPERATION_FAILED';}
function controlResources(id: string, action: 'check' | 'purge') {
    return new Promise<void>((resolve, reject) => {
        execFile('/usr/bin/sudo', ['-n', '--', '/usr/local/libexec/nestos-extension-resources', action, id],
            {timeout: action === 'check' ? 4000 : 120_000, maxBuffer: 8192}, (error, stdout) => {
                if (!error && stdout.trim() === (action === 'check' ? 'ready' : 'purged')) resolve();
                else reject(new ExtensionError(503, action === 'check' ? 'EXTENSION_RESOURCES_NOT_READY' : 'EXTENSION_RESOURCE_CLEANUP_PENDING'));
            });
    });
}
