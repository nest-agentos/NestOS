import './session-cards.css';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {RoomWorkflowOperatorPort, WorkflowSessionRef, WorkflowSessionCard} from '@nestos/app-contracts/services';
import {ViewRefresh} from '../lifecycle/view-refresh';
import {observePanelVisibility, panelVisible} from '../lifecycle/panel-visibility';

const log = createModuleLogger('WorkflowSession');
type OpenRun = (run: string, branch: string) => void;

export function mountSessionRunCards(host: HTMLElement, api: RoomWorkflowOperatorPort, source: WorkflowSessionRef,
    open: OpenRun, visible: () => boolean) {
    const panel = document.createElement('details'), root = document.createElement('section'), summary = document.createElement('summary');
    panel.className = 'swarm-session-panel';
    summary.textContent = t('room.chain.title');
    panel.append(summary, root);
    host.append(panel);
    const active = () => panel.open && panel.isConnected && panelVisible(host, visible) && !host.closest('[hidden],[inert]');
    const refresh = new ViewRefresh({visible: active, report: () => {}, run: cardReader(root, api, source, open, active)});
    const stop = observeCards(panel, host, active, refresh);
    return () => {stop(); void refresh.close(); panel.remove();};
}

function cardReader(root: HTMLElement, api: RoomWorkflowOperatorPort, source: WorkflowSessionRef,
    open: OpenRun, active: () => boolean) {
    let previous = '';
    return async () => {
        const operationId = randomUUID(), started = performance.now();
        if (!previous) root.textContent = t('assistant.loading');
        let stage = 'read';
        try {
            const {cards} = await api.inspectSession({projectId: 'root', operationId, ...source});
            if (!active()) return;
            const current = JSON.stringify(cards);
            if (current !== previous) {
                stage = 'render';
                await updateCards(root, cards, open, active);
                if (active()) previous = current;
            }
            log.debug('workflow.cards', {operationId, stage, result: 'success', durationMs: performance.now() - started});
        } catch (error) {
            if (active()) {previous = ''; root.textContent = t('session.activity.unknown');}
            const code = stage === 'read' ? 'WORKFLOW_CARDS_READ_FAILED' : 'WORKFLOW_CARDS_RENDER_FAILED';
            log.warn('workflow.cards', {operationId, stage, result: 'failure', code, durationMs: performance.now() - started});
            throw error;
        }
    };
}

async function updateCards(root: HTMLElement, cards: WorkflowSessionCard[], open: OpenRun, active: () => boolean) {
    if (!cards.length) {root.hidden = false; root.textContent = t('room.chain.empty'); return;}
    const {renderSessionCards} = await import('./workflow-session');
    if (active()) renderSessionCards(root, cards, open);
}

function observeCards(panel: HTMLDetailsElement, host: HTMLElement, active: () => boolean, refresh: ViewRefresh) {
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
        clearInterval(timer);
        if (!active()) {refresh.pause(); return;}
        refresh.mark('visible', false);
        void refresh.settle();
        timer = setInterval(() => {if (active() && !refresh.busy) refresh.mark('poll');}, 10000);
    };
    const stop = observePanelVisibility(host, sync);
    panel.addEventListener('toggle', sync);
    window.addEventListener('online', sync);
    return () => {
        clearInterval(timer); stop(); panel.removeEventListener('toggle', sync);
        window.removeEventListener('online', sync);
    };
}
