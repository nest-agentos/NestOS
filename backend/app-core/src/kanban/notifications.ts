import {sha256HexSync} from '@nestos/common';
import type {SeqEventJournal} from '@nestos/vfs-core';
import type {ApplicationEventFact} from '@nestos/app-contracts/services';
import type {KanbanBoard, KanbanEvent, KanbanClient} from '@nestos/kanban/contracts';
import {requireValue} from './validation';
import {isKanbanEventRelevant} from '@nestos/kanban';
const relevanceNeedsItem=new Set(['escalated','submit','request-transfer','publish-proposal']);

export interface KanbanNotifications {
    /** Stable identity of the authorized store/project, including the remote authority when applicable. */
    sourceId: string;
    journal: Pick<SeqEventJournal<ApplicationEventFact>, 'transaction'>;
}
const retained = new Set([
    'restart-item', 'report-analysis', 'control-receipt', 'report-issue', 'resolve-issue', 'request-run', 'admit-item', 'publish-plan',
    'prepare-dispatch', 'observe-execution', 'accept-execution', 'create-item', 'edit-item', 'message', 'plan-item', 'set-stage',
    'publish-proposal', 'claim', 'accept-transfer', 'request-transfer', 'submit', 'review', 'escalated', 'apply-discovery',
    'cancel-item', 'close-plan', 'archive-items', 'items.archived', 'restore-item', 'block-item', 'unblock-item', 'link-reference',
    'release-item', 'review-amendment', 'append-record', 'review-record', 'link-record', 'configure-board-settings',
    'configure-automation', 'set-board-control', 'request-board-stop', 'observe-board-stop',
]);

/** Source fact publication and its checkpoint commit together in the authenticated system journal. */
export async function projectKanbanEvents(target: KanbanNotifications, source: KanbanClient, boardId: string, now = Date.now()): Promise<void> {
    requireValue(typeof target.sourceId === 'string' && target.sourceId.length > 0 && target.sourceId.length <= 512, 'INVALID_NOTIFICATION_SOURCE');
    const key = `kanban/${sha256HexSync(JSON.stringify([target.sourceId, boardId]))}`;
    for (let batch = 0; batch < 10; batch++) {
        const raw = await target.journal.transaction(tx => tx.getState(key)), after = raw === null ? 0 : Number(raw);
        requireValue((raw === null || /^\d+$/.test(raw)) && Number.isSafeInteger(after) && after >= 0, 'INVALID_NOTIFICATION_CHECKPOINT');
        const page = await source.events(boardId, after, 200);
        if (!page.length) return;
        const board = await notificationBoards(source,boardId,page);
        let previous = after;
        for (const event of page) {requireValue(event.boardId === boardId && Number.isSafeInteger(event.sequence) && event.sequence === previous + 1, 'INVALID_NOTIFICATION_EVENTS'); previous = event.sequence;}
        await target.journal.transaction(async tx => {
            if (await tx.getState(key) !== raw) return;
            for (const event of page) {
                const fact = project(event, board(event), target.sourceId, now);
                if (fact) await tx.append(`${key}/${event.sequence}`, fact, event.at);
            }
            await tx.setState(key, String(previous));
        });
        if (page.length < 200) return;
    }
}
async function notificationBoards(source:KanbanClient,boardId:string,page:KanbanEvent[]):Promise<(event:KanbanEvent)=>KanbanBoard> {
    const ids=[...new Set(page.flatMap(event=>event.itemId&&relevanceNeedsItem.has(event.kind)?[event.itemId]:[]))];
    if(!source.boardHeader||!source.itemContext||ids.length>8){
        const board=await source.read(boardId);
        return ()=>board;
    }
    const [header,entries]=await Promise.all([source.boardHeader(boardId),Promise.all(ids.map(async id=>{
        try{return await source.itemContext!(boardId,id);}
        catch(error){if((error as {code?:string})?.code!=='ITEM_NOT_FOUND')throw error;}
    }))]);
    if(entries.some(entry=>entry&&entry.board.revision!==header.revision)){
        const board=await source.read(boardId);
        return ()=>board;
    }
    const items=new Map(entries.flatMap(entry=>entry&&!entry.archive?[[entry.item.id,entry.item] as const]:[]));
    return event=>{
        const item=event.itemId?items.get(event.itemId):undefined;
        return {...header,items:item?[item]:[]};
    };
}
function project(event: KanbanEvent, board: KanbanBoard, sourceId: string, now: number): ApplicationEventFact | undefined {
    const rule = board.notifications?.rules?.[`${event.kind}.${event.data.reason ?? ''}`] ?? board.notifications?.rules?.[event.kind];
    if (event.kind !== 'delete-board' && !retained.has(event.kind) && !rule) return undefined;
    if (event.kind === 'apply-discovery' && !event.data.itemIds?.length && !event.data.recordIds?.length) return undefined;
    const reason = event.kind === 'escalated' && /^[a-z][a-z0-9-]{0,79}$/.test(event.data.reason ?? '') ? `.${event.data.reason}` : '';
    const level = rule === 'none' ? undefined : rule ?? defaultLevel(event);
    const notification = isKanbanEventRelevant(event, board, now) ? level : undefined;
    return {type: `kanban.${event.kind}${reason}`, resourceId: `kanban:${JSON.stringify([sourceId, board.id, event.itemId ?? event.data.recordId ?? null])}`,
        operationId: event.operationId, sourceSequence: event.sequence, ...(notification ? {notification} : {})};
}
function defaultLevel(event: KanbanEvent): 'info' | 'error' | undefined {
    if (event.kind === 'report-analysis') return ['analysis-failed','analysis-unknown'].includes(event.data.reason ?? '') ? 'error' : ['analysis-clarification','analysis-ready'].includes(event.data.reason??'') ? 'info' : undefined;
    if (event.kind === 'control-receipt' && ['control-failed','control-unknown'].includes(event.data.reason ?? '')) return 'error';
    if (event.kind === 'escalated' || event.kind === 'observe-execution' && ['execution-unknown','execution-failed','execution-cancelled'].includes(event.data.reason ?? '')) return 'error';
    if (event.kind === 'observe-execution' && event.data.reason === 'execution-succeeded') return 'info';
    if (event.kind === 'append-record' && event.data.reason === 'decision-draft') return 'info';
    if (event.kind === 'apply-discovery' && (['amendment-proposed', 'proposal-created'].includes(event.data.reason ?? '') || event.data.recordIds?.length)) return 'info';
    if (['submit', 'request-transfer', 'publish-proposal'].includes(event.kind)) return 'info';
    return undefined;
}
