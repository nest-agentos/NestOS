import {createModuleLogger, randomUUID} from '@nestos/common';
import type {
    PendingConfirmationRecord, SessionBlackboardPort, SuperadminChangeEvent, SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import {ViewRefresh} from '../lifecycle/view-refresh';
import {observePanelVisibility, panelVisible} from '../lifecycle/panel-visibility';

const log = createModuleLogger('superadmin-blackboard');
type View = ReturnType<typeof import('./BlackboardView').createBlackboardView>;

export interface ManagementBlackboardOptions {
    visits?: import('../projects/blackboard-visits').BlackboardVisits;
    port?: SuperadminPort;
    sessionPort?: SessionBlackboardPort;
    sessionId: string;
    branch: string;
    canOperate: boolean;
    isActive?: () => boolean;
    onProposed?: (record: PendingConfirmationRecord) => void;
    onOpenUrl?: (url: string) => void;
    onInsertPrompt?: (text: string) => Promise<void> | void;
    onSendPrompt?: (text: string) => Promise<void> | void;
    report?: (error: unknown) => void;
}

export interface ManagementBlackboardHandle {
    invalidate(event: SuperadminChangeEvent): void;
    syncConfirmations(records: readonly PendingConfirmationRecord[]): void;
    start(): void;
    close(): void;
}

/** Subscribe before reading. Empty sessions never need the interactive board, preview or Markdown renderer. */
export function mountManagementBlackboard(host: HTMLElement, options: ManagementBlackboardOptions): ManagementBlackboardHandle {
    return new SessionBlackboard(host, options);
}

class SessionBlackboard implements ManagementBlackboardHandle {
    private view?: View;
    private revision = 0;
    private closed = false;
    private confirmations: readonly PendingConfirmationRecord[] = [];
    private readonly release: () => void;
    private readonly refresh = new ViewRefresh({
        visible: () => this.visible(), delay: 150, report: error => this.options.report?.(error), run: () => this.read(),
    });

    constructor(private host: HTMLElement, private options: ManagementBlackboardOptions) {
        const unsubscribe = options.sessionPort?.onChange(event => {
            if (event.sessionId === options.sessionId) this.refresh.mark('blackboard');
        });
        const stop = observePanelVisibility(host, () => {
            if (!this.visible()) this.refresh.pause();
            else if (this.refresh.dirty) this.refresh.mark('resume');
        });
        this.release = () => {stop(); unsubscribe?.();};
    }

    private visible() {return !this.closed && panelVisible(this.host, this.options.isActive);}

    private async read() {
        const {sessionPort, sessionId, branch, port} = this.options;
        const operationId = randomUUID(), started = performance.now(), revision = this.revision;
        const fields = {operation: 'superadmin.blackboard.read', operationId, sessionId};
        let stage = 'read';
        try {
            const snapshot = sessionPort ? await sessionPort.read(sessionId, branch) : await port?.readBlackboard?.(sessionId, branch);
            if (!this.visible() || revision !== this.revision) return;
            if (!this.view && (snapshot?.datasets.length || snapshot?.artifacts?.length || snapshot?.handoff || snapshot?.linked?.length)) {
                stage = 'load-view';
                const {createBlackboardView} = await import('./BlackboardView');
                if (!this.visible() || revision !== this.revision) return;
                this.view = createBlackboardView(this.host, this.options);
                this.view.applySnapshot(snapshot);
                this.view.syncConfirmations(this.confirmations);
            } else this.view?.applySnapshot(snapshot);
            log.debug('blackboard.read', {...fields, stage, result: 'success', count: snapshot?.datasets.length ?? 0,
                durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (this.closed || revision !== this.revision) return;
            const code = String((error as {code?: unknown})?.code ?? '');
            log.warn('blackboard.read', {...fields, stage, result: 'failure', durationMs: Math.round(performance.now() - started),
                code: /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'BLACKBOARD_READ_FAILED'});
            if (stage === 'load-view') this.options.report?.(error);
            this.view?.readFailed();
        }
    }

    invalidate(event: SuperadminChangeEvent) {
        if (event.kind === 'permissions') {this.revision++; this.refresh.mark('permissions'); return;}
        if ((event.kind === 'blackboard' && (!event.resourceId || event.resourceId === this.options.sessionId)) || event.kind === 'refresh') {
            this.refresh.mark(event.kind);
        }
    }

    syncConfirmations(records: readonly PendingConfirmationRecord[]) {
        this.confirmations = records;
        this.view?.syncConfirmations(records);
    }

    start() {this.refresh.mark('open');}

    close() {
        this.closed = true;
        this.release();
        void this.refresh.close();
        this.view?.close();
    }
}
