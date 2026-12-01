import type {RemoteTerminals, ServerTerminal, ServerTerminals} from '@nestos/app-contracts/services';
import type {ApplicationConnection, ConnectionState} from './application-connection';

type Ports = {serverTerminals?: ServerTerminals; remoteTerminals?: RemoteTerminals};
type Connection = Pick<ApplicationConnection, 'subscribeStatus' | 'close'> & {ready: Promise<{backend: Ports}>};
interface Lease {ports: Promise<Ports>; invalid: boolean; unwatch?: () => void;}
const lost = (state: ConnectionState) => state === 'expired' || state === 'view-error';

/** Reacquire terminal capabilities on demand without replacing the mounted settings. */
export class TerminalView {
    private readonly primary: Lease;
    private recovery?: Lease & {close: () => Promise<void>};
    private closed = false;
    readonly ports: Ports;

    constructor(primary: Pick<Connection, 'subscribeStatus'>, ports: Ports,
        private readonly connect: () => Connection) {
        this.primary = {ports: Promise.resolve(ports), invalid: false};
        this.primary.unwatch = primary.subscribeStatus(state => {if (lost(state)) this.primary.invalid = true;});
        this.ports = {
            serverTerminals: ports.serverTerminals && this.bind('serverTerminals', ports.serverTerminals),
            remoteTerminals: ports.remoteTerminals && this.bind('remoteTerminals', ports.remoteTerminals),
        };
    }

    async close(): Promise<void> {
        this.closed = true;
        this.primary.unwatch?.();
        await this.recovery?.close();
    }

    private lease(): Lease {
        if (this.closed) throw new DOMException('Terminal view closed', 'AbortError');
        if (!this.primary.invalid) return this.primary;
        if (this.recovery) return this.recovery;
        const connection = this.connect();
        const lease: NonNullable<TerminalView['recovery']> = {
            invalid: false,
            ports: connection.ready.then(root => root.backend).catch(error => {retire(); throw error;}),
            close: () => {lease.invalid = true; lease.unwatch?.(); return connection.close();},
        };
        const retire = () => {
            if (this.recovery === lease) this.recovery = undefined;
            void lease.close().catch(() => {});
        };
        this.recovery = lease;
        lease.unwatch = connection.subscribeStatus(state => {if (lost(state)) retire();});
        if (lease.invalid) lease.unwatch();
        return lease;
    }

    private bind<K extends keyof Ports>(port: K, original: NonNullable<Ports[K]>): NonNullable<Ports[K]> {
        return new Proxy(original, {get: (target, key) => {
            const value = Reflect.get(target, key);
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
                const lease = this.lease(), current = (await lease.ports)[port];
                if (this.closed || lease.invalid) throw new DOMException('Terminal view closed', 'AbortError');
                const method = current && Reflect.get(current, key);
                if (typeof method !== 'function')
                    throw Object.assign(new Error('Terminal access is unavailable'), {code: 'TERMINAL_UNAVAILABLE'});
                const result = await Reflect.apply(method, current, args);
                return key === 'openTerminal' || key === 'openShell' || key === 'attachLocalSession' || key === 'attachSession'
                    ? bindSession(result as ServerTerminal, lease) : result;
            };
        }});
    }
}

function bindSession(session: ServerTerminal, lease: Lease): ServerTerminal {
    return new Proxy(session, {get: (target, key) => {
        if (key === 'dispose') return async () => {
            try {await target.dispose();}
            catch (error) {if (!lease.invalid) throw error;}
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
    }});
}
