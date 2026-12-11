import {randomUUID, t} from '@nestos/common';
import type {CodeMcpAdmin, CodeMcpVmmAction, CodeMcpVmmCommand, CodeMcpVmmView} from '@nestos/app-contracts';
import {element, button, errorCode} from './elements';
const messages: Partial<Record<string, Parameters<typeof t>[0]>> = {
    VMM_CONTROL_DISABLED: 'codemcp.vmm.code.VMM_CONTROL_DISABLED',
    VMM_STATUS_UNAVAILABLE: 'codemcp.vmm.code.VMM_STATUS_UNAVAILABLE',
    VMM_UNIT_UNAVAILABLE: 'codemcp.vmm.code.VMM_UNIT_UNAVAILABLE',
    VMM_RECEIPT_NOT_FOUND: 'codemcp.vmm.code.VMM_RECEIPT_NOT_FOUND',
    VMM_OPERATION_IN_PROGRESS: 'codemcp.vmm.code.VMM_OPERATION_IN_PROGRESS',
};

export class CodeMcpVmmPanel {
    readonly section = element('section');
    private view?: CodeMcpVmmView;
    private command?: CodeMcpVmmCommand;
    private error?: string;
    private busy = false;
    private timer?: ReturnType<typeof setTimeout>;
    private delay = 1000;
    constructor(private readonly service: CodeMcpAdmin, private readonly signal: AbortSignal) {
        signal.addEventListener('abort', () => clearTimeout(this.timer), {once: true});
    }
    set(view: CodeMcpVmmView) {
        if (!this.busy && !this.command) this.view = view;
        this.render();
        this.schedule();
    }
    private render() {
        const view = this.view;
        if (!view) return;
        const canAct = view.canControl && !view.busy && !this.busy && !this.command;
        const state = element('p', t(`codemcp.vmm.state.${view.state}`));
        const operations = element('div');
        operations.append(button(t('codemcp.vmm.start'), () => this.submit('start'), !canAct || view.state === 'active'),
            button(t('codemcp.vmm.stop'), () => this.submit('stop'), !canAct || view.state === 'inactive'),
            button(t('codemcp.vmm.restart'), () => this.submit('restart'), !canAct || view.state !== 'active'),
            button(t('codemcp.refresh'), () => this.refresh(), this.busy));
        this.section.replaceChildren(element('h3', 'cell-cmcp'), state, operations);
        if (view.code) this.section.append(element('p', showCode(view.code)));
        if (view.operation) {
            const receipt = view.operation;
            const status = element('p', [t(`codemcp.vmm.${receipt.action}`), t(`codemcp.vmm.receipt.${receipt.state}`), receipt.code, receipt.operationId].join(' · '));
            status.setAttribute('role', 'status'); this.section.append(status);
        }
        if (this.error) this.section.append(element('p', showCode(this.error)));
        if (this.command && !this.busy) this.section.append(button(t('codemcp.reconcile'), () => this.refresh()));
    }
    private async submit(action: CodeMcpVmmAction) {
        if (this.busy || this.command || !this.view?.canControl) return;
        if (action !== 'start' && !window.confirm(t(`codemcp.vmm.confirm.${action}`))) return;
        this.command = {action, operationId: randomUUID()};
        this.busy = true; this.error = undefined; this.delay = 1000; this.render();
        try {
            const receipt = await this.service.controlVmm(this.command, this.signal);
            this.view = {...this.view, operation: receipt}; this.command = undefined;
        } catch (error) {this.error = errorCode(error);}
        finally {
            this.busy = false;
            if (!this.signal.aborted) {this.render(); this.schedule();}
        }
    }
    private async refresh() {
        if (this.busy || this.signal.aborted) return;
        this.busy = true; this.render();
        try {
            const active = this.view?.operation?.state === 'running' ? this.view.operation.operationId : undefined;
            this.view = await this.service.vmm(this.command?.operationId ?? active, this.signal);
            this.error = this.command && !this.view.operation ? 'VMM_RECEIPT_NOT_FOUND' : undefined;
            this.command = undefined;
        } catch (error) {this.error = errorCode(error);}
        finally {
            this.busy = false;
            if (!this.signal.aborted) {this.render(); this.schedule();}
        }
    }
    private schedule() {
        clearTimeout(this.timer);
        if (this.signal.aborted || this.error || this.view?.operation?.state !== 'running') return;
        this.timer = setTimeout(() => void this.refresh(), this.delay);
        this.delay = Math.min(30_000, this.delay * 2);
    }
}

function showCode(code: string) {
    const message = Object.hasOwn(messages, code) ? messages[code] : undefined;
    return message ? t(message) : code;
}
