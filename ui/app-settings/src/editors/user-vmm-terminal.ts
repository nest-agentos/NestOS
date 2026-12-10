import type {ServerTerminals} from '@nestos/app-contracts/services';
import {randomUUID, t} from '@nestos/common';
import type {TerminalWidget} from '@nestos/terminal-ui';

export class UserVmmTerminal {
    private dialog?: HTMLDialogElement;
    private terminal?: TerminalWidget;

    constructor(private readonly container: HTMLElement, private readonly terminals: ServerTerminals) {}

    async open(userId: string): Promise<void> {
        if (this.dialog || !this.terminals.openVmmShell) return;
        const dialog = this.dialog = document.createElement('dialog');
        dialog.className = 'um-vmm-terminal';
        const heading = document.createElement('h3');
        heading.textContent = t('userManagement.vmm.terminalTitle', {vm:'cell-'+userId});
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'um-btn';
        close.textContent = t('userManagement.vmm.closeTerminal');
        const help = document.createElement('p');
        help.textContent = t('userManagement.vmm.loginInstructions');
        const body = document.createElement('div');
        body.className = 'um-vmm-terminal__body';
        dialog.setAttribute('aria-label', heading.textContent);
        dialog.append(heading, close, help, body);
        close.addEventListener('click', () => dialog.close(), {once:true});
        dialog.addEventListener('close', () => {void this.destroy();}, {once:true});
        this.container.append(dialog);
        dialog.showModal();
        await this.mount(dialog, body, userId);
    }

    private async mount(dialog: HTMLDialogElement, body: HTMLElement, userId: string): Promise<void> {
        try {
            const {TerminalWidget} = await import('@nestos/terminal-ui');
            if (this.dialog !== dialog) return;
            this.terminal = new TerminalWidget(body, {openTerminal:() => this.terminals.openVmmShell!(userId)},
                key => t(key as Parameters<typeof t>[0]), undefined, randomUUID);
            await this.terminal.render();
        } catch {
            if (this.dialog === dialog) body.textContent = t('userManagement.vmm.error');
        }
    }

    async destroy(): Promise<void> {
        const terminal = this.terminal, dialog = this.dialog;
        this.terminal = undefined;
        this.dialog = undefined;
        dialog?.remove();
        await terminal?.destroy();
    }
}
