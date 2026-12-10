import type {harnessObservation} from '@nestos/app-contracts';
import type {SessionActivity} from '@nestos/durable-kernel/contracts';
import type {VFSNodeUI} from '@nestos/vfs-ui';

export const SESSION_STATUSES = ['running', 'waiting_approval', 'completed'] as const;
export type SessionStatusFilter = typeof SESSION_STATUSES[number];
export type SessionStatuses = Map<string, SessionStatusFilter | undefined>;

export function localFilterStatus(raw: unknown): SessionStatusFilter | undefined {
    const activity = raw as SessionActivity | undefined;
    if (!activity?.counts || !activity.pending) return;
    if (activity.pending.approval > 0) return 'waiting_approval';
    if (activity.counts.running > 0) return 'running';
    const counts = activity.counts;
    const pending = counts.queued + counts.created + counts.waiting + counts.paused + counts.blocked
        + activity.pending.input + activity.pending.cleanup;
    if (pending === 0 && activity.latestExit?.status === 'succeeded') return 'completed';
}

export function remoteFilterStatus(state: ReturnType<typeof harnessObservation>): SessionStatusFilter | undefined {
    if (state.connection === 'offline' || state.stale || state.nativeError || state.refreshError) return;
    if (state.execution === 'waiting-approval') return 'waiting_approval';
    if (state.execution === 'running') return 'running';
    if ((state.execution === 'idle' || state.execution === 'unknown') && state.lastResult === 'completed') return 'completed';
}

export function filterSessionRows(items: VFSNodeUI[], statuses: SessionStatuses, filter: SessionStatusFilter): VFSNodeUI[] {
    return items.flatMap<VFSNodeUI>(item => {
        const children = item.children && filterSessionRows(item.children, statuses, filter);
        if (!statuses.has(item.id) || statuses.get(item.id) === filter) return [{...item, children}];
        return children?.map(child => ({...child, parentId: item.parentId})) ?? [];
    });
}
