import {createRequire, isBuiltin} from 'node:module';
import {compileFunction} from 'node:vm';
import {join} from 'node:path';
import {createServer, type ServerOptions} from 'node:https';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {ExtensionError, type ExtensionBundle} from './bundle';
import {ExtensionAudit} from './audit';

type Input = {method: 'GET' | 'POST'; resource: string; body: Buffer; ip: string; authorize: () => Promise<boolean>};
type Reply = {status: number; body: unknown};
interface ExtensionContext {
    stateDir: string;
    users(): Promise<string[]>;
    audit: Pick<ExtensionAudit, 'append' | 'recent'>;
    listenHttps(options: ServerOptions, address: {host: string; port: number}, listener: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<void>;
}
interface ModuleValue {invoke(input: Input): Promise<Reply>; dispose(): Promise<void>}
const requires = createRequire(import.meta.url);

export class ExtensionModule {
    private disposeTask?: Promise<void>;
    private readonly requests = new Set<Promise<unknown>>();
    private readonly listeners: ReturnType<typeof createServer>[] = [];
    private service?: ModuleValue;
    private records?: ExtensionAudit;
    alive = true;
    private constructor() {}
    static async start(directory: string, bundle: ExtensionBundle, users: () => Promise<string[]>) {
        const instance = new ExtensionModule();
        try {
            await instance.activate(directory, bundle, users);
            return instance;
        } catch (error) {await instance.close(); throw error;}
    }
    private async activate(directory: string, bundle: ExtensionBundle, users: () => Promise<string[]>) {
        const capabilities = new Set(bundle.capabilities);
        if (capabilities.has('audit.write')) this.records = await ExtensionAudit.open(directory);
        const context: ExtensionContext = {stateDir: join(directory, 'state'),
            users: capabilities.has('accounts.read') ? users : () => denied('ACCOUNTS_READ'),
            audit: this.records ?? {append: () => denied('AUDIT'), recent: () => denied('AUDIT')},
            listenHttps: capabilities.has('https.listen') ? this.listen.bind(this) : () => denied('HTTPS_LISTEN')};
        const module = {exports: {} as {activate?: (context: ExtensionContext) => Promise<ModuleValue>}};
        compileFunction(bundle.entry, ['module', 'exports', 'require'], {filename: join(directory, 'extension.cjs')})(module, module.exports, builtin);
        if (typeof module.exports.activate !== 'function') throw new ExtensionError(400, 'EXTENSION_ENTRY_INVALID');
        const service = await module.exports.activate(context);
        if (!service || typeof service.dispose !== 'function' || typeof service.invoke !== 'function') throw new ExtensionError(400, 'EXTENSION_ENTRY_INVALID');
        this.service = service;
    }
    invoke(input: Input) {
        if (!this.alive || !this.service) throw new ExtensionError(503, 'EXTENSION_UNAVAILABLE');
        return this.track(this.service.invoke(input));
    }
    close() {
        this.alive = false;
        return this.disposeTask ??= this.dispose().catch(error => {this.disposeTask = undefined; throw error;});
    }
    private async dispose() {
        await Promise.all(this.listeners.map(server => new Promise<void>(resolve => {server.close(() => resolve()); server.closeAllConnections();})));
        await Promise.allSettled(this.requests);
        try {await this.service?.dispose();}
        finally {await this.records?.close(); this.records = undefined; this.service = undefined; this.listeners.length = 0;}
    }
    private track<T>(promise: Promise<T>) {
        this.requests.add(promise);
        return promise.finally(() => this.requests.delete(promise));
    }
    private async listen(options: ServerOptions, address: {host: string; port: number}, listener: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
        if (!this.alive || this.listeners.length >= 4) throw new ExtensionError(409, 'EXTENSION_LISTENER_LIMIT');
        const server = createServer(options, (request, response) => {
            if (!this.alive) {response.writeHead(503).end(); return;}
            void this.track(Promise.resolve().then(() => listener(request, response))).catch(() => response.destroy());
        });
        server.maxConnections = 48;
        this.listeners.push(server);
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(address, () => {server.off('error', reject); resolve();});
        });
    }
}

function builtin(id: string) {
    if (!id.startsWith('node:') || !isBuiltin(id)) throw new ExtensionError(403, 'EXTENSION_DEPENDENCY_DENIED');
    return requires(id);
}
function denied(capability: string): Promise<never> {return Promise.reject(new ExtensionError(403, 'EXTENSION_' + capability + '_DENIED'));}
