import type {KanbanClient, KanbanDecisionSourceSession} from '@nestos/kanban/contracts';
import {t} from '@nestos/common';
import {confirmHandoff} from '../navigation/conversation-navigation';
import type {WorkspaceHandle} from '../workspaces/module';
import type {PageHost} from '../workspaces/page-entry';

type Actions = Pick<import('./windows').KanbanWindowWorkbench, 'openLoopCreation' | 'openDecisionCreation'>;

function supportsCreation(handle?: WorkspaceHandle): handle is WorkspaceHandle & Actions {
    return !!handle && 'openLoopCreation' in handle && typeof handle.openLoopCreation === 'function'
        && 'openDecisionCreation' in handle && typeof handle.openDecisionCreation === 'function';
}

/** Session actions resolve the destination after navigation, never during session startup. */
export function kanbanNavigation(navigate: PageHost['navigate'], current: () => WorkspaceHandle | undefined, signal: AbortSignal) {
    const open = async (resourceId: string) => {
        signal.throwIfAborted();
        await navigate({target: 'kanban', resourceId}, true);
        signal.throwIfAborted();
        const actions = current();
        if (!supportsCreation(actions)) throw new Error(t('kanban.errors.DECISION_SESSION_UNAVAILABLE'));
        return actions;
    };
    return {
        startDecision: async (board: string) => {
            if (!await confirmHandoff('conversationNavigation.decision', 'conversationNavigation.startDecision')) return;
            signal.throwIfAborted();
            await (await open('/board/' + encodeURIComponent(board) + '/@decision')).openDecisionCreation(board, false);
        },
        createLoop: async (source: KanbanDecisionSourceSession) => (await open('/@loops')).openLoopCreation(source),
        projectDecisions: async (id: string) => {
            const {projectDecisionsPath} = await import('./links');
            signal.throwIfAborted();
            await navigate({target: 'kanban', resourceId: projectDecisionsPath(id)});
        },
        entity: async (board: string, id: string, kind: 'task' | 'decision') => {
            const {kanbanEntityPath} = await import('./links');
            signal.throwIfAborted();
            await navigate({target: 'kanban', resourceId: kanbanEntityPath(board, id, kind)}, true);
        },
    };
}

export function unavailableResource(service: KanbanClient) {
    let cleanup: ((id: string) => Promise<boolean>) | undefined;
    return async (id: string) => {
        const {unavailableConversationCleanup} = await import('./unavailable-conversation');
        cleanup ??= unavailableConversationCleanup(service);
        return cleanup(id);
    };
}
