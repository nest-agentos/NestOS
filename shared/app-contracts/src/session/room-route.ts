export interface RoomRoute {projectId: string; roomId?: string; branchId?: string}
const prefix = '@room/';
export function roomPath(projectId: string, roomId?: string, branchId?: string): string {
    return prefix + projectId + (roomId ? '/' + roomId + (branchId ? '/' + branchId : '') : '');
}
export function roomRoute(path: string): RoomRoute | undefined {
    if (!path.startsWith(prefix)) return;
    const [projectId, roomId, branchId, extra] = path.slice(prefix.length).split('/');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) || extra !== undefined
        || branchId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(branchId)
        || roomId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(roomId)) return;
    return branchId ? {projectId, roomId, branchId} : {projectId, roomId};
}
