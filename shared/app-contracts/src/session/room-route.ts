export interface RoomRoute {projectId: string; roomId?: string; branchId?: string; chain?: true; chainId?: string}
const prefix = '@room/';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function roomPath(projectId: string, roomId?: string, branchId?: string): string {
    return prefix + projectId + (roomId ? '/' + roomId + (branchId ? '/' + branchId : '') : '');
}
export function roomChainPath(projectId: string, chainId?: string): string {
    return prefix + projectId + '/chains' + (chainId ? '/' + chainId : '');
}
export function roomRoute(path: string): RoomRoute | undefined {
    if (!path.startsWith(prefix)) return;
    const [projectId, roomId, branchId, extra] = path.slice(prefix.length).split('/');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) || extra !== undefined) return;
    if (roomId === 'chains') return !branchId || uuid.test(branchId) ? {projectId, chain: true, chainId: branchId} : undefined;
    if (branchId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(branchId) || roomId !== undefined && !uuid.test(roomId)) return;
    return branchId ? {projectId, roomId, branchId} : {projectId, roomId};
}
