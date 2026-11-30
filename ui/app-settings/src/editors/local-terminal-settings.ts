import {t} from '@nestos/common';
import {TerminalWidget} from '@nestos/terminal-ui';
import type {ServerTerminals} from '@nestos/app-contracts/services';

const LAST_LOCAL_SESSION_KEY = 'nestos.terminal.localSession';

function readStored(key: string): string {
    try { return globalThis.localStorage?.getItem(key) ?? ''; }
    catch { return ''; }
}

function writeStored(key: string, value: string): void {
    try { globalThis.localStorage?.setItem(key, value); }
    catch { /* ignore storage restrictions */ }
}

export class LocalTerminalSettings {
    private readonly sessions = document.createElement('select');
    private readonly status = document.createElement('p');
    private readonly screen = document.createElement('div');
    private readonly fields = document.createElement('fieldset');
    private readonly pill = document.createElement('div');
    private readonly pillLabel = document.createElement('span');
    private widget?: TerminalWidget;
    private closed = false;
    private visible = true;
    constructor(private readonly root: HTMLElement, private readonly service: ServerTerminals) {}

    render(): void {
        this.sessions.setAttribute('aria-label', t('terminal.ssh.sessions'));
        this.fields.className = 'settings-ssh__bar';
        this.status.className = 'settings-ssh__status';
        this.screen.className = 'settings-ssh__screen';
        this.pill.className = 'settings-ssh__pill';
        this.pill.hidden = true;
        this.status.setAttribute('role', 'status');
        this.fields.append(this.sessions, this.button(t('terminal.ssh.list'), () => this.list()),
            this.button(t('terminal.ssh.connect'), () => this.connect(), true));
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.textContent = t('terminal.ssh.switch');
        switchBtn.onclick = () => this.setBarCollapsed(false);
        this.pill.replaceChildren(this.pillLabel, switchBtn);
        this.root.replaceChildren(this.pill, this.fields, this.status, this.screen);
        this.showSessions([]);
        void this.run(() => this.list());
    }

    private setBarCollapsed(collapsed: boolean): void {
        this.fields.hidden = collapsed;
        this.pill.hidden = !collapsed;
    }

    private button(label: string, action: () => Promise<void>, primary = false): HTMLButtonElement {
        const button = document.createElement('button');
        button.textContent = label;
        button.type = 'button';
        if (primary) button.className = 'settings-ssh__primary';
        button.onclick = () => void this.run(action);
        return button;
    }

    private async list(): Promise<void> {
        const previous = this.sessions.value || readStored(LAST_LOCAL_SESSION_KEY);
        const names = await this.service.listLocalSessions();
        if (this.closed) return;
        this.showSessions(names, previous);
        this.status.textContent = names.length ? '' : t('terminal.local.noSessions');
    }

    private showSessions(names: string[], previous = ''): void {
        this.sessions.replaceChildren(new Option(t('terminal.ssh.select'), ''), ...names.map(name => new Option(name, name)));
        this.sessions.value = names.includes(previous) ? previous : names.length === 1 ? names[0]! : '';
    }

    private async connect(): Promise<void> {
        const target = this.sessions.value;
        if (!target) throw new Error(t('terminal.ssh.select'));
        writeStored(LAST_LOCAL_SESSION_KEY, target);
        await this.widget?.destroy();
        if (this.closed) return;
        this.widget = new TerminalWidget(this.screen, {openTerminal: () => this.service.attachLocalSession(target)}, key => {
            switch (key) {
                case 'terminal.description': return t('terminal.local.description');
                case 'terminal.connected': return t('terminal.local.connected');
                case 'terminal.open': return t('terminal.ssh.reconnect');
                case 'terminal.exited': return t('terminal.sessionExited');
                case 'terminal.connecting': return t('terminal.ssh.busy');
                default: return t(key as Parameters<typeof t>[0]);
            }
        });
        this.widget.setVisible(this.visible);
        this.pillLabel.textContent = `tmux · ${target}`;
        this.setBarCollapsed(true);
        await this.widget.render();
    }

    setVisible(visible: boolean): void { this.visible = visible; this.widget?.setVisible(visible); }

    private async run(action: () => Promise<void>): Promise<void> {
        if (this.fields.disabled || this.closed) return;
        this.fields.disabled = true;
        this.status.textContent = t('terminal.ssh.busy');
        try { this.status.textContent = ''; await action(); }
        catch (error) { this.status.textContent = error instanceof Error ? error.message : t('terminal.failed'); }
        finally { this.fields.disabled = false; }
    }

    async destroy(): Promise<void> {
        this.closed = true;
        await this.widget?.destroy();
    }
}
