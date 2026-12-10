import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open, rename, unlink, writeFile} from 'node:fs/promises';
import {isIP} from 'node:net';
import path from 'node:path';
import {FSError} from '@nestos/vfs-core';
import {createModuleLogger} from '@nestos/common';
import type {SshConnection, SshConnectionDraft} from '@nestos/app-contracts/services';
import {SshError} from './ssh-errors';
import {privateDirectory} from '../runtime/paths';

export interface SshVmmTarget {
    vmId: string;
    host: string;
    port: number;
    fingerprint: string;
}

interface State {
    connections: SshConnection[];
    trust: Record<string, string>;
}

const logger = createModuleLogger('remote-terminal');
const MAX_FILE = 256 * 1024;
const MAX_ENTRIES = 64;
export const endpoint = ({host, port}: SshConnection): string => JSON.stringify([host, port]);

export function validSessionName(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

function connectionFields(draft: SshConnectionDraft) {
    if (!draft || typeof draft.host !== 'string' || typeof draft.name !== 'string' || typeof draft.username !== 'string')
        throw new FSError('EINVAL', 'Enter a connection name, hostname and SSH user');
    const host = draft.host.trim().toLowerCase().replace(/\.$/, '');
    const name = draft.name.trim(), username = draft.username.trim(), {port, target} = draft;
    if (!host || host.length > 253 || (!isIP(host) && !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))
        throw new FSError('EINVAL', 'Enter an IP address or DNS hostname');
    if (!name || name.length > 120 || !/^[^\s\x00-\x1f\x7f]{1,128}$/.test(username) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw new FSError('EINVAL', 'Check the connection name, SSH user and port (1–65535)');
    if (target !== undefined && !validSessionName(target)) throw new FSError('EINVAL', 'Enter a valid tmux session name');
    return {name, host, port, username, target};
}

async function validateKey(key: unknown): Promise<void> {
    if (typeof key !== 'string' || Buffer.byteLength(key) > 16384)
        throw new FSError('EINVAL', 'Provide an unencrypted SSH private key of at most 16 KiB');
    const {default: ssh2} = await import('ssh2');
    const parsed = ssh2.utils.parseKey(key);
    if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey())
        throw new FSError('EINVAL', 'Provide a valid unencrypted SSH private key');
}

function ownedConnection(state: State, id: string): SshConnection {
    const item = state.connections.find(connection => connection.id === id);
    if (!item) throw new FSError('EACCES', 'Select a saved SSH connection in your account');
    return item;
}

/** One instance per authenticated account, shared by its views. */
export class SshStore {
    private tail = Promise.resolve();
    constructor(private readonly directory: string, private readonly vmmTarget?: () => SshVmmTarget | undefined) {}

    private requireTarget(connection: Pick<SshConnection, 'host' | 'port'>): SshVmmTarget | undefined {
        if (!this.vmmTarget) return undefined;
        const target = this.vmmTarget();
        if (!target || target.host !== connection.host || target.port !== connection.port)
            throw new SshError('SSH_VMM_TARGET_DENIED');
        return target;
    }

    verifyVmmHost(connection: SshConnection, fingerprint: string): void {
        const target = this.requireTarget(connection);
        if (target && target.fingerprint !== fingerprint) throw new SshError('SSH_VMM_HOST_CHANGED');
    }

    private async readFile(name: string, limit: number): Promise<string> {
        const file = await open(path.join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const info = await file.stat();
            if (!info.isFile() || info.size > limit || info.mode & 0o077 || info.uid !== process.getuid?.())
                throw new FSError('EACCES', 'Check SSH storage ownership and permissions');
            return await file.readFile('utf8');
        } finally { await file.close(); }
    }

    private async read(): Promise<State> {
        await privateDirectory(this.directory);
        try { return JSON.parse(await this.readFile('state.json', MAX_FILE)) as State; }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {connections: [], trust: {}};
            throw error;
        }
    }

    private serial<T>(action: () => Promise<T>): Promise<T> {
        const result = this.tail.then(action);
        this.tail = result.then(() => {}, () => {});
        return result;
    }

    private async publish(state: State): Promise<void> {
        const contents = JSON.stringify(state);
        if (Buffer.byteLength(contents) > MAX_FILE) throw new FSError('EBUSY', 'Delete an unused SSH connection first');
        const temp = path.join(this.directory, `state-${randomUUID()}.tmp`);
        try {
            await writeFile(temp, contents, {mode: 0o600, flag: 'wx'});
            await rename(temp, path.join(this.directory, 'state.json'));
        } finally { await unlink(temp).catch(() => {}); }
    }

    async list() { return (await this.read()).connections; }

    async identify(id: string) {
        const state = await this.read(), connection = ownedConnection(state, id);
        const target = this.requireTarget(connection), trusted = state.trust[endpoint(connection)];
        return {connection, fingerprint: target && trusted !== target.fingerprint ? undefined : trusted};
    }

    resolve(id: string) {
        return this.serial(async () => {
            const snapshot = await this.identify(id);
            if (!snapshot.fingerprint) throw new SshError('SSH_UNKNOWN_HOST');
            const privateKey = await this.readFile(this.keyName(snapshot.connection.credentialId), 16384);
            return {...snapshot, fingerprint: snapshot.fingerprint, privateKey};
        });
    }

    async save(draft: SshConnectionDraft): Promise<SshConnection> {
        const fields = connectionFields(draft), {privateKey} = draft;
        this.requireTarget(fields);
        if (privateKey !== undefined) await validateKey(privateKey);
        return this.serial(async () => {
            this.requireTarget(fields);
            const state = await this.read();
            const existing = draft.id === undefined ? undefined : ownedConnection(state, draft.id);
            if (draft.credentialId !== undefined && !state.connections.some(row => row.credentialId === draft.credentialId))
                throw new FSError('EACCES', 'Select a credential in your account');
            const credentialId = privateKey ? randomUUID() : draft.credentialId ?? existing?.credentialId;
            if (!credentialId) throw new FSError('EINVAL', 'Enter an SSH private key or select a saved credential');
            if (!existing && state.connections.length >= MAX_ENTRIES) throw new FSError('EBUSY', 'Delete an unused SSH connection first');
            const connection = {...fields, id: existing?.id ?? randomUUID(), credentialId};
            state.connections = [...state.connections.filter(item => item.id !== connection.id), connection];
            this.removeUnusedTrust(state, existing);
            await this.publishConnection(state, connection, privateKey);
            await this.removeUnusedKey(state, existing?.credentialId);
            return connection;
        });
    }

    async delete(id: string): Promise<void> {
        await this.serial(async () => {
            const state = await this.read(), connection = ownedConnection(state, id);
            state.connections = state.connections.filter(item => item.id !== id);
            this.removeUnusedTrust(state, connection);
            await this.publish(state);
            await this.removeUnusedKey(state, connection.credentialId);
        });
    }

    private async publishConnection(state: State, connection: SshConnection, key?: string): Promise<void> {
        if (!key) { await this.publish(state); return; }
        const file = path.join(this.directory, this.keyName(connection.credentialId));
        const handle = await open(file, 'wx', 0o600);
        try {
            try { await handle.writeFile(key); await handle.sync(); }
            finally { await handle.close(); }
            await this.publish(state);
        } catch (error) { await this.unlinkCredential(file); throw error; }
    }

    private keyName(id: string): string {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new FSError('EIO', 'Invalid SSH credential reference');
        return `credential-${id}`;
    }

    private removeUnusedTrust(state: State, connection?: SshConnection): void {
        if (!connection) return;
        const address = endpoint(connection);
        if (!state.connections.some(item => endpoint(item) === address)) delete state.trust[address];
    }

    private async removeUnusedKey(state: State, id?: string): Promise<void> {
        if (!id || state.connections.some(item => item.credentialId === id)) return;
        // Credentials become unreachable as soon as state.json is published.
        await this.unlinkCredential(path.join(this.directory, this.keyName(id)));
    }

    private async unlinkCredential(file: string): Promise<void> {
        const started = Date.now();
        try { await unlink(file); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            logger.warn('SSH credential cleanup failed', {operation: 'unlinkCredential', operationId: randomUUID(),
                stage: 'storage', result: 'failure', code: 'SSH_CREDENTIAL_CLEANUP_FAILED', durationMs: Date.now() - started});
        }
    }

    confirm(connection: SshConnection, fingerprint: string, previous?: string): Promise<void> {
        return this.serial(async () => {
            const state = await this.read();
            const address = endpoint(connection);
            this.verifyVmmHost(connection, fingerprint);
            const target = this.requireTarget(connection);
            const trusted = target && state.trust[address] !== target.fingerprint ? undefined : state.trust[address];
            if (endpoint(ownedConnection(state, connection.id)) !== address || trusted !== previous)
                throw new FSError('EBUSY', 'The SSH connection or trust changed. Inspect the host again');
            if (!previous && Object.keys(state.trust).length >= MAX_ENTRIES)
                throw new FSError('EBUSY', 'The SSH host trust limit has been reached');
            state.trust[address] = fingerprint;
            await this.publish(state);
        });
    }
}
