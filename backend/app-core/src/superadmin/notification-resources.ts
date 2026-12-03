import {FSError} from '@nestos/vfs-core';
import type {ResourceRef, SuperadminResourceSummary} from '@nestos/app-contracts/superadmin';
import type {UserEventService} from '../events/service';

export async function notificationResource(events: UserEventService | undefined, scope: string, target: ResourceRef) {
    if (target.kind !== 'notification' || target.scope !== scope) throw new FSError('EACCES', 'Notification belongs to another user scope');
    if (!events) throw new FSError('ECAPABILITY', 'Notification journal unavailable');
    const row = await events.getNotification(target.id);
    if (!row) throw new FSError('ENOENT', 'Notification expired or unavailable');
    return row;
}

export function notificationSummary(row: NonNullable<Awaited<ReturnType<UserEventService['getNotification']>>>,
    scope: string, canOperate: boolean): SuperadminResourceSummary {
    const {event, read} = row;
    return {ref: {kind: 'notification', scope, id: event.id, revision: String(read)},
        title: event.value.type, status: read ? 'read' : 'unread', updatedAt: event.occurredAt, source: 'local',
        availableActions: canOperate ? [read ? 'notification.mark_unread' : 'notification.mark_read'] : [],
        metadata: {level: event.value.notification ?? null, resourceId: event.value.resourceId ?? null,
            operationId: event.value.operationId ?? null}};
}
