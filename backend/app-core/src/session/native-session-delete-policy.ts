import type {HarnessSession} from '@nestos/cells-driver';

export function nativeSessionDeletion(kind: string, session: Pick<HarnessSession, 'status' | 'activeTurnId' | 'archived' | 'owned'>) {
    if (session.activeTurnId) return 'unavailable';
    if (kind === 'codex') {
        // Codex Cells accepts an owned idle thread or an archived unloaded thread.
        if (session.status === 'notLoaded') return session.archived ? 'available' : 'archive-required';
        return session.status === 'idle' && session.owned ? 'available' : 'unavailable';
    }
    return session.status === 'notLoaded' || session.status === 'idle' || session.status === null ? 'available' : 'unavailable';
}
