import type {SessionSnapshot, SessionManagementPort} from '@nestos/llm-session/contracts';
import type {ConversationClient, ConversationContexts} from '../runtime/conversation-contexts';

/** Mirror host-owned execution into a reader without binding or submitting another run. */
export function observeConversation<T extends ConversationClient['sessionManager']>(manager: T, observation?: Pick<ConversationContexts, 'subscribe'>): T {
    if (!observation) return manager;
    let mirrored: SessionSnapshot | undefined;
    const listeners = new Set<(event: Parameters<Parameters<T['onEvent']>[0]>[0]) => void>();
    let releaseUpstream: (() => void) | undefined;
    const notify = (event: Parameters<Parameters<T['onEvent']>[0]>[0]) => {
        for (const listener of [...listeners]) listener(event);
    };
    const ensureUpstream = () => {
        if (releaseUpstream) return;
        const local = manager.onEvent(event => {
            const current = manager.getSnapshot();
            if (event.type !== 'instructions:changed') {
                const keepMirrored = mirrored?.isRunning && !current.isRunning
                    && String(event.type) !== 'session:bound' && event.type !== 'branch:switched';
                if (!keepMirrored) mirrored = undefined;
            }
            notify(event);
        });
        const remote = observation.subscribe((id, event, snapshot) => {
            const current = manager.getSnapshot();
            if (id !== current.sessionId || !matches(current, snapshot)) return;
            if (current.isRunning) return;
            if (event.type === 'instructions:changed' && !snapshot.isRunning && !mirrored) return;
            if (!snapshot.isRunning && isStaleIdleSnapshot(snapshot, current, event)) return;
            mirrored = snapshot;
            notify(event);
        });
        releaseUpstream = () => {local(); remote(); mirrored = undefined; releaseUpstream = undefined;};
    };
    const projected: ConversationClient['sessionManager'] & Pick<SessionManagementPort, 'getSessions' | 'getStatus' | 'isGenerating'> = {
        getSessions: () => projected.getSnapshot().sessions,
        getStatus: () => projected.getSnapshot().status,
        isGenerating: () => projected.getSnapshot().isRunning,
        getSnapshot: () => {
            const local = manager.getSnapshot();
            if (local.isRunning) return local;
            return mirrored && matches(local, mirrored) ? mirrored : local;
        },
        onGlobalEvent: listener => manager.onGlobalEvent(listener),
        onEvent: listener => {
            listeners.add(listener);
            ensureUpstream();
            return () => {
                listeners.delete(listener);
                if (listeners.size === 0) releaseUpstream?.();
            };
        },
    };
    return projectMethods(manager, projected);
}
function isStaleIdleSnapshot(remote: SessionSnapshot, local: SessionSnapshot, event: {type?: string}): boolean {
    if (event.type === 'messages:deleted' || event.type === 'round:deleted' || event.type === 'branch:switched') return false;
    const remoteRev = remote.view?.manifest.revision ?? 0, localRev = local.view?.manifest.revision ?? 0;
    if (remoteRev < localRev) return true;
    const remoteLen = remote.sessions?.length ?? 0, localLen = local.sessions?.length ?? 0;
    return remoteRev === localRev && remoteLen < localLen;
}
function matches(left: SessionSnapshot, right: SessionSnapshot): boolean {
    return left.sessionId === right.sessionId && left.view?.manifest.currentBranch === right.view?.manifest.currentBranch;
}
function projectMethods<T extends object>(manager: T, projected: object): T {
    return new Proxy(manager, {get(target, key) {
        if (Object.hasOwn(projected, key)) return Reflect.get(projected, key);
        const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    }});
}
