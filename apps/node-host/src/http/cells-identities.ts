import {randomUUID} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {FSError} from '@nestos/vfs-core';
import {z} from 'zod';
import {writePrivateJSON} from '../storage/private-json';
import {privateDirectory} from '../runtime/paths';

const userId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const connectionId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const identifier = z.string().min(1).max(256);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mode = z.enum(['individual', 'shared']);
const verified = z.object({principalId: connectionId, authorizationRevision: z.string().regex(/^[a-f0-9]{64}$/)});
const assignment = z.object({userId, connectionId});
const change = z.strictObject({serverId: identifier, expectedRevision: revision, mode, users: z.array(assignment.strict()).max(100)});
const node = z.strictObject({serverId: identifier, revision, mode, users: z.array(assignment.extend({...verified.shape, bindingId: z.string().min(1).max(512).optional()})).max(100)});
const catalog = z.strictObject({version: z.literal(1), nodes: z.array(node).max(256)});
type Catalog = z.infer<typeof catalog>;
type Identity = z.infer<typeof verified>;
type Verify = (id: string, serverId: string) => Promise<Identity>;

export class CellsIdentities {
    private readonly listeners=new Set<(serverId:string)=>void>();

    onChange(listener:(serverId:string)=>void) {
        this.listeners.add(listener);
        return ()=>{this.listeners.delete(listener);};
    }

    private tail: Promise<unknown> = Promise.resolve();
    private constructor(private readonly file: string, private state: Catalog) {}

    static async open(directory: string): Promise<CellsIdentities> {
        const file = path.join(await privateDirectory(directory), 'cells-identities.json');
        return new CellsIdentities(file, await load(file));
    }

    list(ownerId: string) {
        const rows = ownerId === 'admin' ? this.state.nodes.map(node => ({
            ...node, users: node.users.map(({bindingId: _bindingId, ...user}) => user),
        }))
            : this.state.nodes.filter(node => node.users.some(user => user.userId === ownerId)).map(node => ({
                ...node, users: node.users.filter(user => user.userId === ownerId).map(({userId, principalId, authorizationRevision}) =>
                    ({userId, principalId, authorizationRevision})),
            }));
        return structuredClone(rows);
    }

    mapping(ownerId: string, serverId: string) {
        const node = this.state.nodes.find(node => node.serverId === serverId);
        const user = node?.users.find(user => user.userId === ownerId);
        if (!user) throw new FSError('EACCES', 'No Cells identity mapping for this user');
        const dedicated = node!.mode === 'individual' && user.principalId === ownerId && ownerId !== 'owner'
            && node!.users.filter(entry => entry.principalId === user.principalId).length === 1;
        return {...user, dedicated, bindingId: user.bindingId ?? legacyBinding(serverId, user.userId)};
    }

    replace(input: unknown, enrolled: ReadonlySet<string>, verify: Verify, authorize: () => Promise<boolean>) {
        const save = this.tail.catch(() => {}).then(() => this.commit(input, enrolled, verify, authorize));
        this.tail = save;
        return save;
    }

    private async commit(input: unknown, enrolled: ReadonlySet<string>, verify: Verify, authorize: () => Promise<boolean>) {
        const request = parse(change, input);
        const existing = this.state.nodes.find(node => node.serverId === request.serverId);
        if ((existing?.revision ?? 0) !== request.expectedRevision) throw new FSError('ECONFLICT', 'Cells identity mapping changed');
        assertAssignments(request, enrolled);
        const proofs = await verifyAssignments(request, verify);
        if (request.mode === 'individual' && new Set([...proofs.values()].map(proof => proof.principalId)).size !== request.users.length)
            throw new FSError('EINVAL', 'Individual Cells mappings require distinct remote principals');
        const users = request.users.map(user => bindIdentity(user, proofs.get(user.connectionId)!, existing));
        const updated = parse(node, {serverId: request.serverId, revision: request.expectedRevision + 1, mode: request.mode, users});
        const state = parse(catalog, {version: 1, nodes: [...this.state.nodes.filter(node => node.serverId !== updated.serverId), updated]});
        if (!await authorize()) throw new FSError('EACCES', 'Administrator enrollment changed during verification');
        try {
            await writePrivateJSON(this.file, state);
            this.state = state;
        }
        catch (error) {
            this.state = await load(this.file);
            throw new FSError('EIO', 'Cells mapping persistence could not be confirmed; reload before retrying', undefined, undefined,
                error instanceof Error ? error : undefined);
        } finally {
            for(const listener of this.listeners)listener(updated.serverId);
        }
        return {...updated, users: updated.users.map(({bindingId: _bindingId, ...user}) => user)};
    }
}

async function verifyAssignments(request: z.infer<typeof change>, verify: Verify): Promise<Map<string, Identity>> {
    const ids = [...new Set(request.users.map(user => user.connectionId))];
    const proofs = new Map<string, Identity>();
    for (let start = 0; start < ids.length; start += 8) {
        const batch = await Promise.all(ids.slice(start, start + 8).map(async id => [id, await verify(id, request.serverId)] as const));
        for (const [id, identity] of batch) proofs.set(id, identity);
    }
    return proofs;
}

function bindIdentity(user: z.infer<typeof assignment>, proof: Identity, existing: z.infer<typeof node> | undefined) {
    const prior = existing?.users.find(item => item.userId === user.userId);
    const unchanged = prior && prior.principalId === proof.principalId && prior.authorizationRevision === proof.authorizationRevision;
    const bindingId = unchanged ? prior.bindingId ?? legacyBinding(existing!.serverId, user.userId) : randomUUID();
    return {...user, ...proof, bindingId};
}
const legacyBinding = (serverId: string, userId: string) => 'legacy:' + JSON.stringify([serverId, userId]);

function assertAssignments(request: z.infer<typeof change>, enrolled: ReadonlySet<string>): void {
    const users = new Set(request.users.map(user => user.userId));
    if (users.size !== request.users.length) throw new FSError('EINVAL', 'Duplicate NestOS user in Cells mapping');
    if ([...users].some(user => !enrolled.has(user))) throw new FSError('ENOENT', 'Cells mapping requires enrolled NestOS users');
    if (request.mode === 'shared' && new Set(request.users.map(user => user.connectionId)).size > 1)
        throw new FSError('EINVAL', 'Shared Cells mapping requires one connection');
}

async function load(file: string): Promise<Catalog> {
    try {
        const info = await lstat(file);
        if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())))
            throw new FSError('EACCES', 'Cells identity storage must be private');
        return parse(catalog, JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {version: 1, nodes: []};
        throw error;
    }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) throw new FSError('EINVAL', 'Invalid Cells identity mapping');
    return result.data;
}
