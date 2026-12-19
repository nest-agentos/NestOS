import type {ApplicationBackend, ApplicationServices, ApplicationEventFact, ApplicationEvents} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {VfsJsonStore} from '../persistence/vfs-json-store';
import {ASSISTANT_ADD_EVENT, type ShortcutRequest} from './assistant-actions';
import type {AssistantDialog} from './assistant-dialog';
import {mountLaunchers, updateUnread} from './assistant-launcher';
import {moduleLoader} from '../lifecycle/module-loader';

const log = createModuleLogger('assistant-menu');
export interface Options {
    services: ApplicationServices | (() => Promise<ApplicationServices>);
    backend: Pick<ApplicationBackend, 'assistantOverview'> & {events?: Pick<ApplicationEvents, 'listNotifications' | 'setNotificationRead'>};
    documents: Pick<VfsJsonStore, 'read' | 'write' | 'flush'>;
    current(): {workspace: string; resource: string; title: string}; navigate(target: {target: string; resourceId?: string}): Promise<void>;
    events?:{subscribe(listener:(events:readonly ApplicationEventFact[])=>void):()=>void};
    readAssistant?: import('../types').AppOptions['readAssistant'];
    notificationBadge?: {unread?: number; read?: () => Promise<{unread: number}>; subscribe?: (listener: (count: number) => void) => () => void};
    home?(): Promise<void>; openSuperadmin?(): Promise<void>; signal: AbortSignal;
}

export function installAssistantMenu(options: Options): () => void {
    const controller = new AbortController(), {signal} = controller;
    const badge = options.notificationBadge;
    let unread = badge?.unread, dialog: AssistantDialog | undefined;
    const load = moduleLoader(async () => {
        const {AssistantDialog} = await import('./assistant-dialog');
        if (signal.aborted) return;
        const next = new AssistantDialog(options, buttons, unread);
        try {next.install();} catch (error) {next.close(); throw error;}
        return dialog = next;
    });
    const activate = (open: (view: AssistantDialog) => void) => {
        if (dialog) return open(dialog);
        void activateDialog(buttons, load, open, signal);
    };
    const {buttons, release} = mountLaunchers(button => activate(view => view.open(button)), signal);
    document.addEventListener(ASSISTANT_ADD_EVENT, event => {
        const request = (event as CustomEvent<ShortcutRequest>).detail;
        activate(view => {void view.addFromNavigation(request);});
    }, {signal});
    if (badge) updateUnread(buttons, unread);
    const unsubscribe = badge?.subscribe?.(count => {
        unread = count;
        if (dialog) dialog.setUnread(count); else updateUnread(buttons, count);
    });
    // Hosts without a count stream still compute their badge from the overview.
    if (!badge?.subscribe) activate(() => {});
    return bindLifetime(options.signal, controller, () => {unsubscribe?.(); dialog?.close(); release();});
}

function bindLifetime(signal: AbortSignal, controller: AbortController, release: () => void) {
    const close = () => {if (!controller.signal.aborted) {controller.abort(); release();}};
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, {once: true, signal: controller.signal});
    return close;
}

async function activateDialog(buttons: HTMLButtonElement[], load: () => Promise<AssistantDialog | undefined>,
    open: (view: AssistantDialog) => void, signal: AbortSignal): Promise<void> {
    const started = performance.now();
    for (const button of buttons) button.setAttribute('aria-busy', 'true');
    try {
        const dialog = await load();
        if (dialog && !signal.aborted) open(dialog);
    } catch {
        if (signal.aborted) return;
        log.warn('assistant.menu', {operationId: randomUUID(), stage: 'load', result: 'failure',
            code: 'ASSISTANT_MODULE_UNAVAILABLE', durationMs: Math.round(performance.now() - started)});
        for (const button of buttons) button.title = t('assistant.openFailed');
    } finally {
        for (const button of buttons) button.removeAttribute('aria-busy');
    }
}
