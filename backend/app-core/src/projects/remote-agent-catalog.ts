import { ENTITY_ICONS, t } from '@nestos/common';
import type { HarnessClient, HarnessProfile } from '@nestos/cells-driver';
import type { ProjectRemoteMountPort } from '@nestos/app-contracts/services';
export interface RemoteHarnessAgent { id: string; name: string; description: string; source: string; icon: string; connectionId: string; profile: HarnessProfile }
type Connection = ReturnType<ProjectRemoteMountPort['connections']>[number];
type ReadProfiles = (client: HarnessClient, connection: Connection) => Promise<HarnessProfile[]>;
const profiles = async (client: HarnessClient) => (await client.profiles({timeoutMs: 3000})).profiles;

/** Only verified cells connections and server-advertised project harnesses appear. */
export async function listRemoteHarnessAgents(remote?: ProjectRemoteMountPort): Promise<RemoteHarnessAgent[]> {
    return remote ? listAgents(remote, profiles) : [];
}

async function listAgents(remote: ProjectRemoteMountPort, read: ReadProfiles): Promise<RemoteHarnessAgent[]> {
    const results = await Promise.allSettled(remote.connections().filter(c => c.projects && c.enabled !== false).map(async connection => {
        const client = await remote.harness(connection.id);
        try {
            const result = await read(client, connection);
            return result.filter(profile => profile.projectRuntime).map(profile => ({
                id: 'remote:' + JSON.stringify([connection.id, profile.id]), name: `${connection.name} · ${profile.kind} · ${profile.id}`,
                description: t('harness.remoteAgents'), source: connection.name, icon: ENTITY_ICONS.remoteAgent, connectionId: connection.id, profile}));
        } finally { await client.close(); }
    }));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
}

interface Reads {
    users: number;
    pending: Map<string, Promise<HarnessProfile[]>>;
    stop(): void;
}
const active = new WeakMap<ProjectRemoteMountPort, Reads>();

/** Reauthorize every client. Only a verified grant can join the same pending profiles request. */
async function readProfiles(reads: Reads, client: HarnessClient, connection: Connection) {
    const grant = connection.authorization;
    if (!connection.serverId || !grant?.principalId || !grant.revision || grant.anonymous !== false || connection.anonymous) return profiles(client);
    const key = JSON.stringify([connection.id, connection.serverId, connection.endpoint, connection.protocol,
        connection.username, connection.credentialRef, grant.principalId, grant.revision]);
    const current = reads.pending.get(key);
    if (current) return structuredClone(await current);
    const next = profiles(client);
    reads.pending.set(key, next);
    try {return await next;}
    finally {reads.pending.delete(key);}
}

function observeReads(remote: ProjectRemoteMountPort): Reads {
    const reads: Reads = {users: 0, pending: new Map(), stop: () => stop()};
    const stop = remote.onChange(() => {
        if (active.get(remote) === reads) active.delete(remote);
    });
    active.set(remote, reads);
    return reads;
}

/** One source generation spans overlapping toolbox reads, never a completed request. */
export async function listToolboxHarnessAgents(remote?: ProjectRemoteMountPort): Promise<RemoteHarnessAgent[]> {
    if (!remote?.onChange) return listRemoteHarnessAgents(remote);
    const reads = active.get(remote) ?? observeReads(remote);
    reads.users++;
    try {
        const agents = await listAgents(remote, (client, connection) => active.get(remote) === reads
            ? readProfiles(reads, client, connection) : Promise.resolve([]));
        return active.get(remote) === reads ? agents : [];
    } finally {
        if (--reads.users === 0) {
            if (active.get(remote) === reads) active.delete(remote);
            reads.stop();
        }
    }
}
