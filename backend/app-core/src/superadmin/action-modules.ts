import {SUPERADMIN_ACTIONS, type PendingConfirmationRecord, type ResourceRef, type SuperadminActionName, type SuperadminOperationReceipt,
    type SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import {SuperadminPluginRegistry, type SuperadminActionHandler} from '@nestos/superadmin';
import {FSError} from '@nestos/vfs-core';
import type {UserEventService} from '../events/service';
import {applyKanbanAction, kanbanActionTarget} from './kanban-resources';
import {mailDeletion} from './mail-deletion';
import {notificationResource} from './notification-resources';

export type SuperadminManagedAction = Omit<SuperadminActionHandler<SuperadminActionName, ResourceRef, PendingConfirmationRecord, SuperadminBatchItemRecord>, 'inspect'> & {
    admit?(proposal: PendingConfirmationRecord): Promise<void>;
    reconcile?(proposal: PendingConfirmationRecord, item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord | undefined>;
    inspect(target: ResourceRef): Promise<{revision: string | number; title: string; mailPreview?: SuperadminBatchItemRecord['mailPreview']; decisionReview?: SuperadminBatchItemRecord['decisionReview']}>;
};
interface Sources {actorId: string; mail?: () => LocalApplicationServices['vfs']; authorizeMail?(record: PendingConfirmationRecord): Promise<void>; kanban?: () => LocalApplicationServices['kanban']; events?: UserEventService;
    gmail?: SuperadminManagedAction;
    archives?: SuperadminManagedAction[];
    swarm?: SuperadminManagedAction;
    receipt(operationId: string): Promise<SuperadminOperationReceipt | undefined>}

export function createSuperadminActionModules(sources: Sources) {
    const scope = `user:${sources.actorId}`;
    return new SuperadminPluginRegistry<never, SuperadminManagedAction>([
        ...(sources.archives ? [{id: 'archives', actions: sources.archives}] : []),
        ...(sources.gmail ? [{id: 'google-mail', actions: [sources.gmail]}] : []),
        ...(sources.swarm ? [{id: 'swarm', actions: [sources.swarm]}] : []),
        {id: 'kanban', actions: kanbanActions(sources, scope)},
        {id: 'notifications', actions: notificationActions(sources.events, scope)},
        ...(sources.mail && sources.authorizeMail ? [{id: 'mail', actions: [mailDeletion(sources.mail, sources.actorId, sources.authorizeMail)]}] : []),
    ]);
}

function kanbanActions(sources: Sources, scope: string): SuperadminManagedAction[] {
    const source = (target: ResourceRef) => {
        const client = sources.kanban?.();
        if (!client) throw new FSError('ECAPABILITY', 'Kanban unavailable');
        if (target.scope !== scope) throw new FSError('EACCES', 'Kanban belongs to another user scope');
        return client;
    };
    return SUPERADMIN_ACTIONS.filter(id => id.startsWith('kanban.')).map(id => ({id,
        inspect: target => kanbanActionTarget(source(target), target, id, sources.receipt),
        apply: (proposal, item) => applyKanbanAction(source(item.target), proposal, item),
    }));
}

function notificationActions(events: Sources['events'], scope: string): SuperadminManagedAction[] {
    return (['notification.mark_read', 'notification.mark_unread'] as const).map(id => ({id,
        async inspect(target) {
            const row = await notificationResource(events, scope, target);
            return {revision: String(row.read), title: row.event.value.type};
        },
        async apply(_proposal, item) {
            if (item.target.kind !== 'notification' || item.target.scope !== scope) throw new FSError('EACCES', 'Notification belongs to another user scope');
            if (!events) throw new FSError('ECAPABILITY', 'Notification journal unavailable');
            const read = id === 'notification.mark_read';
            await events.setNotificationRead(item.target.id, read, item.expectedRevisions.controlRevision === 'true', item.operationId);
            return {...item, status: 'succeeded', resultRef: {...item.target, revision: String(read)}};
        },
    }));
}
