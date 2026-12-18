import {createModuleLogger, randomUUID} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {IEditor} from '@nestos/ui-common-adapter';
import {observePanelVisibility, panelVisible} from '../lifecycle/panel-visibility';
import {mountManagementBlackboard} from './blackboard';
import type {ManagementPanels} from './workbench-panels';

const log = createModuleLogger('session-panels');

export interface SessionPanelOptions {
    visits?: import('../projects/blackboard-visits').BlackboardVisits;
    sessionId: string;
    branch: string;
    management?: ManagementPanels;
    backend: Pick<ApplicationBackend, 'roomWorkflows' | 'blackboard' | 'reportClientDiagnostic'>;
    isActive(): boolean;
    editor(): IEditor | undefined;
    openResource(path: string): Promise<void>;
    openUrl?(url: string): void;
    report(error: unknown): void;
}

function sessionPanelActions(options: SessionPanelOptions) {
    const submit = async (text: string, send: boolean) => {
        const editor = options.editor();
        if (!editor || !options.isActive()) return;
        if (send && editor.commands.sendMessage) await editor.commands.sendMessage({text});
        else if (editor.commands.appendDraft) await editor.commands.appendDraft({text});
        else if (!send) {editor.setText?.(text); editor.focus?.();}
    };
    return {
        branch: options.branch, isActive: options.isActive, sessionPort: options.backend.blackboard,
        onInsertPrompt: (text: string) => submit(text, false),
        onSendPrompt: (text: string) => submit(text, true),
    };
}

function mountOrdinaryBlackboard(host: HTMLElement, options: SessionPanelOptions) {
    const board = mountManagementBlackboard(host, {
        ...sessionPanelActions(options), visits:options.visits, sessionId: options.sessionId, report: options.report, canOperate: false,
        onOpenUrl: options.openUrl ?? (url => {if (url.startsWith('#/')) window.location.hash = url;}),
    });
    board.start();
    return () => board.close();
}

/** A retained tab may be hidden or disposed while its optional controls are downloading. */
export function attachSessionPanels(host: HTMLElement, options: SessionPanelOptions) {
    const {management} = options;
    if (!management && !options.backend.blackboard) return;
    let closed = false, loading = false, release: (() => void) | undefined;
    const visible = () => !closed && panelVisible(host, options.isActive);
    const sync = async () => {
        if (loading || release || !visible()) return;
        loading = true;
        const fields = {operationId: randomUUID(), sessionId: options.sessionId, stage: management ? 'management' : 'blackboard'};
        const started = performance.now();
        try {
            if (management) {
                const {mountManagedSession} = await import('./managed-session');
                if (!visible()) return;
                release = mountManagedSession(host, options, management, sessionPanelActions(options));
            } else release = mountOrdinaryBlackboard(host, options);
            stop();
            log.debug('session.panels', {...fields, result: 'success', durationMs: performance.now() - started});
        } catch (error) {
            if (closed) return;
            log.warn('session.panels', {...fields, result: 'failure', code: 'SESSION_PANEL_FAILED', durationMs: performance.now() - started});
            options.report(error);
        } finally {loading = false;}
    };
    const stop = observePanelVisibility(host, sync);
    void sync();
    return () => {closed = true; stop(); release?.();};
}
