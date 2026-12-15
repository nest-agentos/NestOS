import {lstat, readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import {diagnosticContext} from '@nestos/common';
import {USER_MODULE_ACTIONS, type UserModuleAction, type UserModulePolicy} from '@nestos/app-contracts/user-permissions';
import {writePrivateJSON} from './private-json';
import type {AuditPort} from '../logging/audit-log';

const userId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DEFAULT_DENIED_ACTIONS = new Set<UserModuleAction>(['superadmin.view', 'superadmin.operate', 'mcp.use']);
const SUPERADMIN_LOCKED_ACTIONS: readonly UserModuleAction[] = ['superadmin.view', 'superadmin.operate'];

export function defaultModuleActions(id: string): Record<UserModuleAction, boolean> {
    return Object.fromEntries(
        USER_MODULE_ACTIONS.map(action => [action, id === 'admin' || !DEFAULT_DENIED_ACTIONS.has(action)]),
    ) as Record<UserModuleAction, boolean>;
}

function normalizeActions(id: string, stored: Partial<Record<UserModuleAction, boolean>>): Record<UserModuleAction, boolean> {
    const defaults = defaultModuleActions(id);
    return Object.fromEntries(
        USER_MODULE_ACTIONS.map(action => [action, stored[action] ?? defaults[action]]),
    ) as Record<UserModuleAction, boolean>;
}

const storedActions = z.object(
    Object.fromEntries(USER_MODULE_ACTIONS.map(action => [
        action,
        action === 'swarms.use' || DEFAULT_DENIED_ACTIONS.has(action) ? z.boolean().optional() : z.boolean(),
    ])) as unknown as Record<UserModuleAction, z.ZodType<boolean | undefined>>,
).strict();
const values = {userId, active: z.boolean(), actions: z.record(z.enum(USER_MODULE_ACTIONS), z.boolean()),
    allowedToolIds: z.array(z.string().regex(/^[a-zA-Z0-9_.:/-]{1,160}$/)).max(500).nullable()};
const storedPolicy = z.strictObject({...values, actions: storedActions, revision, passwordSessionEpoch: revision.optional()});
export const userModuleChange = z.strictObject({...values, actions: storedActions.extend({
    'superadmin.view': z.boolean(), 'superadmin.operate': z.boolean(),
}), expectedRevision: revision});
type UserModuleChange = z.infer<typeof userModuleChange>;
const catalog = z.strictObject({version: z.literal(1), users: z.array(storedPolicy).max(1000)});
type StoredPolicy = UserModulePolicy & {passwordSessionEpoch?: number};
type Catalog = {version: 1; users: StoredPolicy[]};

function publicPolicy({passwordSessionEpoch: _epoch, ...policy}: StoredPolicy): UserModulePolicy {
    return structuredClone(policy);
}

export interface UserModuleGate {
    allows(action: UserModuleAction, resourceId?: string): boolean;
    require(action: UserModuleAction, resourceId?: string): void;
    revision(): number;
    subscribe(listener: () => void): () => void;
}

export class UserModulePermissions {
    private tail: Promise<unknown> = Promise.resolve();
    private readonly listeners = new Map<string, Set<() => void>>();
    private constructor(private readonly file: string, private state: Catalog, private readonly audit: AuditPort) {}

    static async open(directory: string, audit: AuditPort) {
        const file = path.join(directory, 'user-modules.json');
        return new UserModulePermissions(file, await load(file), audit);
    }
    active(id: string): boolean {return this.record(id)?.active ?? true;}
    passwordSessionEpoch(id: string): number {return this.record(id)?.passwordSessionEpoch ?? 0;}
    read(id: string): UserModulePolicy {
        return publicPolicy(this.record(id) ?? {userId: id, revision: 0, active: true,
            actions: defaultModuleActions(id), allowedToolIds: null});
    }

    forUser(id: string): UserModuleGate {
        const allows = (action: UserModuleAction, resourceId?: string) => this.allows(id, action, resourceId);
        return {allows, require: (action, resourceId) => {
            if (allows(action, resourceId)) return;
            this.audit.write({...diagnosticContext(), event: 'module.access.denied', operation: action, userId: id, operationId: randomUUID(),
                stage: 'authorize', result: 'failure', code: 'MODULE_ACCESS_DENIED', durationMs: 0});
            throw Object.assign(new FSError('EACCES', 'NestOS module permission denied: ' + action), {remoteCode: 'MODULE_ACCESS_DENIED'});
        }, revision: () => this.record(id)?.revision ?? 0, subscribe: listener => this.subscribe(id, listener)};
    }

    save(input: UserModuleChange, authorize: () => Promise<boolean>) {
        const write = this.tail.catch(() => {}).then(() => this.commit(input, authorize));
        this.tail = write;
        return write;
    }
    private async commit(input: UserModuleChange, authorize: () => Promise<boolean>) {
        const {expectedRevision, ...next} = input, current = this.read(next.userId);
        if (!next.active && next.userId === 'admin') throw new FSError('EACCES', 'The administrator account must remain active');
        if (next.userId === 'admin' && SUPERADMIN_LOCKED_ACTIONS.some(action => !next.actions[action]))
            throw new FSError('EACCES', 'The administrator account must retain superadmin permissions');
        if (current.revision !== expectedRevision) throw new FSError('ECONFLICT', 'User permissions changed; reload before editing');
        if (!await authorize()) throw new FSError('EACCES', 'Administrator enrollment changed; reload');
        const actions = normalizeActions(next.userId, {...next.actions,
            'swarms.use': next.actions['swarms.use'] ?? current.actions['swarms.use'],
            'mcp.use': next.actions['mcp.use'] ?? current.actions['mcp.use']});
        const previousEpoch = this.passwordSessionEpoch(next.userId);
        const epoch = current.active && !next.active ? expectedRevision + 1 : previousEpoch;
        const updated = {...next, actions, allowedToolIds: next.allowedToolIds && [...new Set(next.allowedToolIds)], revision: expectedRevision + 1,
            ...(epoch > 0 && {passwordSessionEpoch: epoch})};
        const state: Catalog = {version: 1, users: [...this.state.users.filter(row => row.userId !== next.userId), updated]};
        catalog.parse(state);
        try {await writePrivateJSON(this.file, state);}
        catch (error) {
            this.state = await load(this.file);
            this.publish(next.userId);
            throw new FSError('EIO', 'User permission persistence could not be confirmed', undefined, undefined, error instanceof Error ? error : undefined);
        }
        this.state = state;
        this.publish(next.userId);
        return publicPolicy(updated);
    }
    private record(id: string) {return this.state.users.find(row => row.userId === id);}
    private allows(id: string, action: UserModuleAction, resourceId?: string): boolean {
        const stored = this.record(id);
        if (!stored) return defaultModuleActions(id)[action];
        return stored.active && stored.actions[action] && (action !== 'tools.use' || resourceId === undefined
            || stored.allowedToolIds === null || stored.allowedToolIds.includes(resourceId));
    }
    private subscribe(id: string, listener: () => void) {
        if (!this.listeners.has(id)) this.listeners.set(id, new Set());
        this.listeners.get(id)!.add(listener);
        return () => {
            const listeners = this.listeners.get(id);
            listeners?.delete(listener);
            if (!listeners?.size) this.listeners.delete(id);
        };
    }
    private publish(id: string) {
        for (const listener of this.listeners.get(id) ?? []) {
            try {listener();}
            catch {this.audit.write({event: 'user.modules.refresh', operationId: randomUUID(), userId: id,
                stage: 'publish', result: 'failure', code: 'USER_MODULE_VIEW_REFRESH_FAILED', durationMs: 0});}
        }
    }
}
async function load(file: string): Promise<Catalog> {
    try {
        const info = await lstat(file);
        if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())))
            throw new FSError('EACCES', 'User permissions storage must be private');
        const value = catalog.safeParse(JSON.parse(await readFile(file, 'utf8')));
        if (!value.success || new Set(value.data.users.map(row => row.userId)).size !== value.data.users.length)
            throw new FSError('EINVAL', 'Invalid user permissions storage');
        return {
            version: 1,
            users: value.data.users.map(row => ({...row, actions: normalizeActions(row.userId, row.actions)})),
        };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {version: 1, users: []};
        if (error instanceof SyntaxError) throw new FSError('EINVAL', 'Invalid user permissions storage');
        throw error;
    }
}

export {catalog as userModulesCatalog};
