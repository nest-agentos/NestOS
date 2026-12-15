import {t} from '@nestos/common';
import type {ConversationSnapshot} from '@nestos/llm-ui';
import type {ICommandBus, SessionInstructionQueue} from '@nestos/llm-session/contracts';
import {InstructionQueuePanel} from '../components/InstructionQueuePanel';
import type {ImageChatOptions} from './image-chat-view';

interface SessionQueuePort {
    readonly commands: ICommandBus;
    readonly sessionId: string;
    current(): boolean;
    snapshot(): SessionInstructionQueue | undefined;
}

function showInterruption(notice: HTMLElement, snapshot: ConversationSnapshot): void {
    const code = snapshot.execution === 'unknown' ? snapshot.error?.code : undefined;
    notice.hidden = !code || code === 'STALE_VIEW';
    if (notice.hidden) {notice.textContent = ''; return;}
    const action = code === 'LLM_INDETERMINATE' && snapshot.allowed.includes('cancel') ? t('chat.execution.checkBeforeRetry') : '';
    const text = [snapshot.error?.message, action, `(${code})`].filter(Boolean).join(' ');
    if (notice.textContent !== text) notice.textContent = text;
}

function queueProgress(queue: SessionInstructionQueue | undefined, snapshot: ConversationSnapshot): string {
    const head = queue?.items[0];
    if (!queue || !head || snapshot.execution === 'unknown') return '';
    if (head.state === 'failed') return t('session.instructions.failed');
    if (head.state === 'uncertain') return t('session.instructions.uncertain');
    if (queue.paused) return t('session.instructions.paused');
    const count = queue.items.filter(item => item.state === 'pending').length;
    if (!count) return '';
    if (snapshot.execution === 'waiting-input') return t('session.instructions.reason.interaction');
    const running = head.state === 'dispatching' && snapshot.execution === 'running';
    return t(running ? 'session.instructions.runningWithQueue' : 'session.instructions.waitingCount', {count});
}

/** Queue storage and dispatch remain with the Session host. */
export function sessionQueueToolbar(queue: SessionQueuePort | undefined, options: ImageChatOptions) {
    let active = true;
    const updates = new Set<() => void>();
    const mountHeader: ImageChatOptions['mountHeader'] = queue ? (root, context) => {
        const borrowed = options.mountHeader?.(root, context);
        const element = document.createElement('section');
        (context.header?.primary ?? root).prepend(element);
        const panel = new InstructionQueuePanel(element, queue.commands, queue.sessionId, () => active && queue.current(), queue.snapshot(), 'popover');
        const update = () => {panel.update(queue.snapshot()); panel.setReadOnly(!active || !queue.current());};
        updates.add(update); update();
        return {update: state => {borrowed?.update?.(state); update();},
            destroy: async () => {updates.delete(update); panel.destroy(); element.remove(); await borrowed?.destroy();}};
    } : options.mountHeader;
    const mount: ImageChatOptions['mountToolbar'] = queue ? (root, context) => {
        const borrowed = options.mountToolbar?.(root, context);
        const notice = document.createElement('div');
        notice.className = 'session-execution-warning'; notice.setAttribute('role', 'status');
        const progress = document.createElement('div');
        progress.className = 'session-queue-progress'; progress.setAttribute('role', 'status');
        const update = (snapshot: ConversationSnapshot) => {
            showInterruption(notice, snapshot);
            const text = queueProgress(queue.snapshot(), snapshot);
            progress.hidden = !text;
            if (progress.textContent !== text) progress.textContent = text;
        };
        root.append(notice, progress); update(context.snapshot);
        return {update: state => {borrowed?.update?.(state); update(state.snapshot);},
            destroy: async () => {notice.remove(); progress.remove(); await borrowed?.destroy();}};
    } : options.mountToolbar;
    return {mount, mountHeader, setActive(value: boolean) {active = value; for (const update of updates) update();}};
}
