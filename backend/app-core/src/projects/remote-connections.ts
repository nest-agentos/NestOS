import { FSError, normalizeVirtualPath } from '@nestos/vfs-core';

export interface RemoteFileSystemConfig {
    protocol?: 'cells' | 'webdav';
    enabled?: boolean;
    anonymous?: boolean;
    authorization?: import('@nestos/cells-driver').RemoteAuthorization;
    id: string; name: string; endpoint: string; username?: string; credentialRef: string; serverId?: string; projects?: boolean;
}
export type RemoteFileSystemInput = Pick<RemoteFileSystemConfig, 'name' | 'endpoint' | 'username' | 'anonymous' | 'protocol'>;

/** Unverified bearer accounts must never collapse into the same absent username. */
export function remoteCredentialIdentity(connection: Pick<RemoteFileSystemConfig, 'username' | 'credentialRef' | 'anonymous' | 'authorization'>): string {
    if (connection.authorization) return JSON.stringify(['principal', connection.authorization.principalId, connection.authorization.anonymous]);
    if (connection.anonymous) return 'anonymous';
    return JSON.stringify(connection.username ? ['basic', connection.username] : ['credential', connection.credentialRef]);
}

/** A verified location change must retain both node identity and its resource-scoped grant. */
export function canReaddressConnection(before:RemoteFileSystemConfig,after:RemoteFileSystemConfig):boolean {
    return !!before.serverId&&before.serverId===after.serverId&&!!before.authorization&&!!after.authorization
        &&before.authorization.principalId===after.authorization.principalId
        &&before.authorization.anonymous===after.authorization.anonymous
        &&before.authorization.revision===after.authorization.revision;
}

export function normalizeConnection(input: RemoteFileSystemInput): RemoteFileSystemInput {
    // Stored catalogs and dialog input both arrive as untrusted shapes: reject them as FSError,
    // never as a TypeError from reading a property of undefined.
    if (input?.protocol !== undefined && !['cells', 'webdav'].includes(input.protocol)) throw new FSError('EINVAL', 'Invalid file protocol');
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const address = typeof input?.endpoint === 'string' ? input.endpoint.trim() : '';
    if (!name || (input?.username !== undefined && (!username || /[:\r\n]/.test(username)))) throw new FSError('EINVAL', 'Invalid connection name or username');
    if (!address) throw new FSError('EINVAL', 'Invalid remote endpoint');
    let endpoint: URL;
    try { endpoint = new URL(address.includes('://') ? address : `http://${address}`); }
    catch { throw new FSError('EINVAL', 'Invalid remote endpoint'); }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new FSError('EINVAL', 'Invalid remote endpoint');
    if (input.anonymous !== undefined && typeof input.anonymous !== 'boolean' || input.anonymous && username)
        throw new FSError('EINVAL', 'Invalid anonymous connection');
    const enabled = (input as {enabled?: unknown}).enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new FSError('EINVAL', 'Invalid connection enabled state');
    return { name, ...(input.protocol ? {protocol: input.protocol} : {}), ...(username ? {username} : {}), ...(input.anonymous ? {anonymous: true} : {}), endpoint: endpoint.href.replace(/\/+$/, '') };
}

/** The first component names a server export, never a physical host directory. */
export function remoteProjectPath(path: string): { alias: string; root: string } {
    if (typeof path !== 'string' || !path.startsWith('/') || /[\\\0]/.test(path) || path.split('/').includes('..')) throw new FSError('EINVAL', 'Invalid remote project path');
    const normalized = normalizeVirtualPath(path);
    const [alias, ...parts] = normalized.slice(1).split('/');
    if (!/^[a-zA-Z0-9_-]+$/.test(alias)) throw new FSError('EINVAL', 'Export alias required');
    return { alias, root: parts.length ? '/' + parts.join('/') : '/' };
}
