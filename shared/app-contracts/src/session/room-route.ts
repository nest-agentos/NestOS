export interface RoomRoute {projectId: string; roomId?: string}
const prefix = '@room/';
export function roomPath(projectId: string, roomId?: string): string {
    return prefix + projectId + (roomId ? '/' + roomId : '');
}
export function roomRoute(path: string): RoomRoute | undefined {
    if (!path.startsWith(prefix)) return;
    const [projectId, roomId, extra] = path.slice(prefix.length).split('/');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) || extra !== undefined
        || roomId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(roomId)) return;
    return {projectId, roomId};
}
