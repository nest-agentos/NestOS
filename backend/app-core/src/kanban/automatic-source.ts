import {sha256HexSync} from '@nestos/common';
import type {KanbanClient,KanbanProjectRecord} from '@nestos/kanban/contracts';
import {validateDecisionSource} from '@nestos/kanban/integration';

/** Recheck the live decision. An archived or revoked source cannot authorize a new turn. */
export function automaticDecision(record:KanbanProjectRecord) {
    return record.status==='confirmed'&&(record.completion??'automatic')==='automatic'&&!record.deletedAt&&!record.archivedAt;
}
export interface AutomaticSource {sourceBoardId:string;recordId:string;snapshot?:unknown}
export async function permitsRecovery(service:Pick<KanbanClient,'record'>,source?:AutomaticSource|null) {
    if(!source||(source.snapshot as {completion?:string}|undefined)?.completion!=='automatic')return false;
    const current=await service.record(source.sourceBoardId,source.recordId);
    if(!automaticDecision(current))return false;
    await validateDecisionSource({record:async()=>current},source);
    return true;
}

type Reply=Parameters<NonNullable<KanbanClient['replyTask']>>[1];
export interface ReplyEvidence {digest:string;turnId:string;sessionId:string}
export function replyDigest(boardId:string,reply:Reply) {
    return sha256HexSync(JSON.stringify([boardId,reply.attemptId,reply.itemId,reply.operationId,reply.replyTo,reply.content]));
}
