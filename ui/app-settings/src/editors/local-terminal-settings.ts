import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {TerminalWidget, type TerminalToolbarHost} from '@nestos/terminal-ui';
import type {ServerTerminals} from '@nestos/app-contracts/services';
import {createTerminalDictation} from './terminal-dictation';

const LAST_LOCAL_SESSION_KEY = 'nestos.terminal.localSession';
const log = createModuleLogger('local-terminal-settings');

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
    private widget?: TerminalWidget;
    private restoreTarget?: string;
    private closed = false;
    private visible = true;
    constructor(
        private readonly root: HTMLElement,
        private readonly service: ServerTerminals,
        private readonly toolbarHost?: TerminalToolbarHost,
    ) {}

    render(): Promise<void> {
        this.sessions.setAttribute('aria-label', t('terminal.ssh.sessions'));
        this.fields.className = 'settings-ssh__bar';
        this.status.className = 'settings-ssh__status';
        this.screen.className = 'settings-ssh__screen';
        this.status.setAttribute('role', 'status');
        this.fields.append(this.sessions, this.button(t('terminal.ssh.list'), () => this.list()),
            this.button(t('terminal.ssh.connect'), () => this.connect(), true));
        this.root.replaceChildren(this.fields, this.status, this.screen);
        this.showSessions([]);
        return this.run(() => this.list(true));
    }

    private button(label: string, action: () => Promise<void>, primary = false): HTMLButtonElement {
        const button = document.createElement('button');
        button.textContent = label;
        button.type = 'button';
        if (primary) button.className = 'settings-ssh__primary';
        button.onclick = () => void this.run(action);
        return button;
    }

    private async list(restore = false): Promise<void> {
        const previous = this.sessions.value || readStored(LAST_LOCAL_SESSION_KEY);
        const names = await this.service.listLocalSessions();
        if (this.closed) return;
        this.showSessions(names, previous);
        this.status.textContent = names.length ? '' : t('terminal.local.noSessions');
        if (!restore || !previous) return;
        if (names.includes(previous)) {
            this.restoreTarget = previous;
            if (this.visible) await this.connect();
        }
        else if (names.length) this.status.textContent = t('terminal.local.sessionMissing');
    }

    private showSessions(names: string[], previous = ''): void {
        this.sessions.replaceChildren(new Option(t('terminal.ssh.select'), ''), ...names.map(name => new Option(name, name)));
        this.sessions.value = names.includes(previous) ? previous : names.length === 1 ? names[0]! : '';
    }

    private async connect(): Promise<void> {
        const target = this.sessions.value;
        if (!target) throw new Error(t('terminal.ssh.select'));
        this.restoreTarget = undefined;
        await this.widget?.destroy();
        if (this.closed) return;
        this.fields.hidden = true;
        this.widget = new TerminalWidget(
            this.screen,
            {openTerminal: async () => {
                const session = await this.service.attachLocalSession(target);
                if (!this.closed) writeStored(LAST_LOCAL_SESSION_KEY, target);
                return session;
            }},
            key => {
                switch (key) {
                    case 'terminal.description': return t('terminal.local.description');
                    case 'terminal.connected': return t('terminal.local.connected');
                    case 'terminal.exited': return t('terminal.sessionExited');
                    case 'terminal.connecting': return t('terminal.ssh.busy');
                    default: return t(key as Parameters<typeof t>[0]);
                }
            },
            {
                listCommands: () => this.service.listCommands(),
                saveCommand: command => this.service.saveCommand(command),
                deleteCommand: id => this.service.deleteCommand(id),
            },
            randomUUID,
            {
                toolbarHost: this.toolbarHost,
                createDictation: createTerminalDictation,
                sessionLabel: target,
                onSessionClick: () => { this.fields.hidden = !this.fields.hidden; },
            },
        );
        this.widget.setVisible(this.visible);
        await this.widget.render();
    }

    setVisible(visible: boolean): void {
        this.visible = visible;
        this.widget?.setVisible(visible);
        if (visible && this.restoreTarget) void this.run(() => this.connect());
    }

    private async run(action: () => Promise<void>): Promise<void> {
        if (this.fields.disabled || this.closed) return;
        this.fields.disabled = true;
        const operationId = randomUUID(), started = performance.now();
        this.status.textContent = t('terminal.ssh.busy');
        try { this.status.textContent = ''; await action(); }
        catch (error) {
            this.status.textContent = error instanceof Error ? error.message : t('terminal.failed');
            log.warn('terminal.tmux.selection', {operationId, stage: 'selection', result: 'failure',
                code: 'LOCAL_TMUX_SELECTION_FAILED', durationMs: Math.round(performance.now() - started)});
        }
        finally { this.fields.disabled = false; }
    }

    async destroy(): Promise<void> {
        this.closed = true;
        await this.widget?.destroy();
    }
}
