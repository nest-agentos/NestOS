import {ACTION_ICONS, t} from '@nestos/common';
import {CHAT_SLOT_CLASSES} from '@nestos/llm-ui';
import {disposeEditorResources} from '../shell/editor-disposal';
import {createChatView, type ChatView} from '@nestos/llm-ui';
import type {createSessionChatBinding} from './session';
import {SessionContextPicker} from './session-context';
import {sessionQueueToolbar} from './session-queue';
import {contextUsagePart, contextUsageRenderer} from './context-usage';
import {flowNodeDocumentPart, flowNodeDocumentRenderer} from './flow-node-document';
import {independentCallPart} from './session-calls';
import {messageOutputsPart} from './message-outputs';
import {prepareImageChatOptions, type ImageChatOptions} from './image-chat-view';

type Binding = ReturnType<typeof createSessionChatBinding>;
export type SessionChatView = ChatView;
export function replaceSessionChatBinding(view: ChatView, binding: Binding, options: ImageChatOptions = {}): Promise<void> {
    return view.replaceBinding(prepare(binding, options), {draft: options.initialDraft});
}
/** Transfer a prepared Session into a host-owned view without replacing its input. */
export async function adoptSessionChatView(view: ChatView, binding: Binding, options: ImageChatOptions = {}): Promise<SessionChatView> {
    await view.replaceBinding(prepare(binding, options)); return view;
}
function prepare(binding: Binding, options: ImageChatOptions): Parameters<typeof createChatView>[1] {
    if (options.renderers?.[messageOutputsPart] || options.renderers?.[independentCallPart])
        throw new Error('Execution output and independent call renderers are reserved by the Session adapter');
    const queue = sessionQueueToolbar(binding.instructionQueue, options), calls = binding.mountCalls();
    const mounted = {...options, mountToolbar: queue.mount};
    let picker: SessionContextPicker | undefined, independent: ReturnType<typeof mountIndependentRun> | undefined;
    const mountToolbar: ImageChatOptions['mountToolbar'] = calls ? (host, context) => {
        const custom = document.createElement('div'); custom.className = CHAT_SLOT_CLASSES.toolbar; host.append(custom);
        const borrowed = mounted.mountToolbar?.(custom, context);
        if (calls) host.append(calls.notices);
        return {update: next => {borrowed?.update?.(next);},
            destroy: async () => {try {await borrowed?.destroy();} finally {custom.remove(); calls?.notices.remove();}}};
    } : mounted.mountToolbar;
    const mountComposerMenu: ImageChatOptions['mountComposerMenu'] = binding.independentEnabled || binding.contextSelection ? (host, context) => {
        const borrowed = options.mountComposerMenu?.(host, context);
        const lowFreqHost = host.querySelector<HTMLElement>('[data-chat-settings-actions]') ?? host;
        const action = independent = binding.independentEnabled ? mountIndependentRun(lowFreqHost, context.view, binding, options.onError) : undefined;
        const current = picker = binding.contextSelection
            ? new SessionContextPicker(lowFreqHost, context, () => binding.contextScope(), query => binding.readContextOptions(query),
                target => binding.supportsContextTarget(target)) : undefined;
        return {update: next => {borrowed?.update?.(next); current?.update(next); action?.update();},
            destroy: async () => {
                current?.destroy(); if (picker === current) picker = undefined;
                action?.destroy(); if (independent === action) independent = undefined;
                await borrowed?.destroy();
            }};
    } : options.mountComposerMenu;
    const images = prepareImageChatOptions({...options, mountHeader: queue.mountHeader, mountToolbar, mountComposerMenu,
        onDraftChange: draft => {picker?.updateDraft(draft); independent?.update(); options.onDraftChange?.(draft);},
        renderers: {...options.renderers, [flowNodeDocumentPart]: flowNodeDocumentRenderer, [contextUsagePart]: contextUsageRenderer,
            ...(calls ? {[independentCallPart]: calls.renderer} : {}), ...(binding.outputsRenderer ? {[messageOutputsPart]: binding.outputsRenderer} : {})},
        source: binding.source, actions: binding.actions, operations: binding.operations}, options.images ?? binding.images);
    return {...images,
        setActive: active => {binding.setActive(active); queue.setActive(active); picker?.setActive(active); options.setActive?.(active);},
        release: () => disposeEditorResources([() => binding.releaseCalls(calls), () => images.release?.()])};
}
function mountIndependentRun(host: HTMLElement, view: ChatView, binding: Binding, onError?: (error: unknown) => void) {
    const row = document.createElement('div'), button = document.createElement('button'), label = document.createElement('span');
    button.type = 'button'; button.className = 'llm-chat__menu-action'; button.dataset.inputAction = 'run-independent';
    button.innerHTML = ACTION_ICONS.branch; label.textContent = t('callable.independent.run'); button.append(label);
    row.append(button); host.append(row);
    function update() {
        row.hidden = !binding.canRunIndependent(view.getDraft());
        button.disabled = view.inputBusy;
    }
    button.onclick = () => {
        update(); if (row.hidden || button.disabled) return;
        const menu = host.closest<HTMLDetailsElement>('.llm-chat__input-menu');
        if (menu) menu.open = false;
        void binding.runIndependent(view).catch(error => onError?.(error));
    };
    update();
    return {update, destroy: () => {button.onclick = null; row.remove();}};
}

/** Session-specific hooks are replaceable; the underlying ChatView and composer stay mounted. */
export async function createRetainedSessionChatView(container: HTMLElement, binding: Binding, options: ImageChatOptions = {}): Promise<SessionChatView> {
    const initial = prepare(binding, options);
    return createChatView(container, initial);
}
