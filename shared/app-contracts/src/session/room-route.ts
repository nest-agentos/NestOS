export interface RoomRoute {projectId: string; roomId?: string; branchId?: string; chain?: true; chainId?: string; invocationId?:string; source?:{sessionId:string;branch:string}}
const prefix = '@room/';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function roomPath(projectId: string, roomId?: string, branchId?: string): string {
    return prefix + projectId + (roomId ? '/' + roomId + (branchId ? '/' + branchId : '') : '');
}
export function roomChainPath(projectId: string, chainId?: string, branchId?:string, invocationId?:string): string {
    return prefix + projectId + '/chains' + (chainId ? '/' + chainId + (branchId ? '/'+branchId+(invocationId?'/'+invocationId:'') : '') : '');
}
export function sessionRoomChainPath(sessionId:string,branch:string) {
    return prefix+'root/chains/from/'+encodeURIComponent(sessionId)+'/'+encodeURIComponent(branch);
}
export function roomRoute(path: string): RoomRoute | undefined {
    if (!path.startsWith(prefix)) return;
    const [projectId, roomId, branchId, extra,...rest] = path.slice(prefix.length).split('/');
    if (projectId==='root' && roomId==='chains' && branchId==='from' && /^[\w-]{1,128}$/.test(extra ?? '') && rest.length===1 && rest[0]) {
        try {return {projectId,chain:true,source:{sessionId:extra,branch:decodeURIComponent(rest[0])}};} catch {return;}
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) return;
    if(rest.length) return roomId==='chains' && rest.length===1 && [branchId,extra,rest[0]].every(id=>uuid.test(id ?? ''))
        ? {projectId,chain:true,chainId:branchId,branchId:extra,invocationId:rest[0]}:undefined;
    if (extra!==undefined) return roomId==='chains' && uuid.test(branchId) && uuid.test(extra)
        ? {projectId,chain:true,chainId:branchId,branchId:extra}:undefined;
    if (roomId === 'chains') return !branchId || uuid.test(branchId) ? {projectId, chain: true, chainId: branchId} : undefined;
    if (branchId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(branchId) || roomId !== undefined && !uuid.test(roomId)) return;
    return branchId ? {projectId, roomId, branchId} : {projectId, roomId};
}
