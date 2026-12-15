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
        root.append(notice); showInterruption(notice, context.snapshot);
        return {update: state => {borrowed?.update?.(state); showInterruption(notice, state.snapshot);},
            destroy: async () => {notice.remove(); await borrowed?.destroy();}};
    } : options.mountToolbar;
    return {mount, mountHeader, setActive(value: boolean) {active = value; for (const update of updates) update();}};
}
