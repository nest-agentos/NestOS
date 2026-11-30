import {TerminalWidget} from '@nestos/terminal-ui';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {RemoteTerminals, SshConnection, SshHostIdentity} from '@nestos/app-contracts/services';

const logger = createModuleLogger('remote-terminal-settings');
type MessageKey = Extract<Parameters<typeof t>[0], `terminal.ssh.${string}`>;
const tr = (key: MessageKey extends `terminal.ssh.${infer S}` ? S : never) => t(`terminal.ssh.${key}`);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
}

function labeled(label: string, control: HTMLElement): HTMLLabelElement {
    const node = element('label', label + ' ');
    node.append(control);
    return node;
}

function input(type = 'text'): HTMLInputElement {
    const node = element('input');
    node.type = type;
    return node;
}

function button(text: string, action: () => void): HTMLButtonElement {
    const node = element('button', text);
    node.type = 'button';
    node.onclick = action;
    return node;
}

async function readKey(file?: File): Promise<string | undefined> {
    if (!file) return undefined;
    const operationId = randomUUID(), started = Date.now();
    const failure = (stage: string, code: string, message: string) => {
        logger.warn('SSH private key import failed', {operation: 'importKey', operationId, stage, result: 'failure',
            code, durationMs: Date.now() - started});
        return new Error(message);
    };
    if (file.size > 16384) throw failure('validation', 'SSH_KEY_TOO_LARGE', tr('keyTooLarge'));
    try { return await file.text(); }
    catch { throw failure('file-read', 'SSH_KEY_READ_FAILED', tr('keyReadFailed')); }
}

function translateTerminal(key: string, tmux: boolean): string {
    switch (key) {
        case 'terminal.description': return tr(tmux ? 'description' : 'shellDescription');
        case 'terminal.connected': return tr(tmux ? 'connected' : 'shellConnected');
        case 'terminal.open': return tr('reconnect');
        case 'terminal.exited': return t('terminal.sessionExited');
        case 'terminal.connecting': return tr('busy');
        default: return t(key as Parameters<typeof t>[0]);
    }
}

export class RemoteTerminalSettings {
    private readonly form = element('form');
    private readonly fields = element('fieldset');
    private readonly status = element('p');
    private readonly hostIdentity = element('p');
    private readonly screen = element('div');
    private readonly picker = element('select');
    private readonly credentials = element('select');
    private readonly sessions = element('select');
    private readonly name = input();
    private readonly host = input();
    private readonly user = input();
    private readonly port = input('number');
    private readonly key = input('file');
    private readonly target = input();
    private connections: SshConnection[] = [];
    private widget?: TerminalWidget;
    private closed = false;
    private busy = false;
    private visible = true;

    constructor(private readonly root: HTMLElement, private readonly service: RemoteTerminals) {}

    render() {
        this.fields.className = 'settings-ssh__fields';
        this.screen.className = 'settings-ssh__screen';
        this.fields.replaceChildren();
        this.status.setAttribute('role', 'status');
        this.form.append(this.fields);
        this.port.min = '1';
        this.port.max = '65535';
        for (const control of [this.name, this.host, this.port, this.user]) control.required = true;
        this.fields.append(labeled(tr('connections'), this.picker), ...this.connectionFields(), ...this.connectionActions());
        this.fields.append(this.hostIdentity, labeled(tr('sessions'), this.sessions),
            button(tr('list'), () => void this.run(() => this.listSessions())),
            button(tr('connectTmux'), () => void this.run(() => this.connect(true))),
            button(tr('openShell'), () => void this.run(() => this.connect(false))));
        this.picker.onchange = () => void this.run(async () => { await this.closeWidget(); this.loadSelection(); });
        this.form.onsubmit = event => { event.preventDefault(); void this.run(() => this.save()); };
        this.root.replaceChildren(this.form, this.status, this.screen);
        return this.run(() => this.reload());
    }

    private connectionFields(): HTMLLabelElement[] {
        return [labeled(tr('name'), this.name), labeled(tr('host'), this.host), labeled(tr('port'), this.port),
            labeled(tr('user'), this.user), labeled(tr('credential'), this.credentials), labeled(tr('key'), this.key),
            labeled(tr('target'), this.target)];
    }

    private connectionActions(): HTMLButtonElement[] {
        const save = element('button', tr('save'));
        save.type = 'submit';
        return [save, button(tr('delete'), () => void this.run(() => this.remove())),
            button(tr('inspect'), () => void this.run(() => this.inspect()))];
    }

    private async reload(id = ''): Promise<void> {
        this.connections = await this.service.listConnections();
        this.updatePicker(id);
    }

    private updatePicker(id: string): void {
        this.picker.replaceChildren(new Option(tr('new'), ''),
            ...this.connections.map(item => new Option(item.name, item.id)));
        this.picker.value = id;
        this.loadSelection();
    }

    private loadSelection(): void {
        const row = this.connections.find(item => item.id === this.picker.value);
        this.name.value = row?.name ?? '';
        this.host.value = row?.host ?? '';
        this.port.value = String(row?.port ?? 22);
        this.user.value = row?.username ?? '';
        this.target.value = row?.target ?? '';
        this.credentials.replaceChildren(new Option('—', ''));
        const labels = new Map(this.connections.map(item => [item.credentialId, item.name]));
        for (const [id, name] of labels) this.credentials.add(new Option(name, id));
        this.credentials.value = row?.credentialId ?? '';
        this.key.value = '';
        this.hostIdentity.replaceChildren();
        this.showSessions(row?.target ? [row.target] : [], row?.target);
    }

    private async save(): Promise<void> {
        const file = this.key.files?.[0];
        this.key.value = '';
        const privateKey = await readKey(file);
        if (this.closed) return;
        const row = await this.service.saveConnection({
            id: this.picker.value || undefined, name: this.name.value, host: this.host.value,
            port: this.port.valueAsNumber, username: this.user.value, target: this.target.value || undefined,
            credentialId: this.credentials.value || undefined, privateKey,
        });
        this.connections = [...this.connections.filter(item => item.id !== row.id), row];
        this.updatePicker(row.id);
        await this.closeWidget();
    }

    private async remove(): Promise<void> {
        const id = this.savedConnection();
        await this.service.deleteConnection(id);
        this.connections = this.connections.filter(item => item.id !== id);
        this.updatePicker('');
        await this.closeWidget();
    }

    private async inspect(): Promise<void> {
        const id = this.savedConnection();
        this.hostIdentity.replaceChildren();
        const identity = await this.service.inspectHost(id);
        this.hostIdentity.replaceChildren(...this.identityFields(id, identity));
    }

    private identityFields(id: string, identity: SshHostIdentity): Node[] {
        const {fingerprint, trustedFingerprint} = identity;
        const displayed = element('code', `${identity.host}:${identity.port} ${fingerprint}`);
        if (fingerprint === trustedFingerprint) return [displayed, element('span', ' ' + tr('trusted'))];
        const confirm = button(tr(trustedFingerprint ? 'replace' : 'confirm'), () => void this.run(async () => {
            await this.service.confirmHost(id, identity);
            this.hostIdentity.replaceChildren(displayed, element('span', ' ' + tr('trusted')));
        }));
        return [element('span', tr('verify') + ' '), displayed,
            ...(trustedFingerprint ? [element('span', ` ${tr('previous')} ${trustedFingerprint} `)] : []), confirm];
    }

    private showSessions(names: string[], preferred?: string): void {
        this.sessions.replaceChildren(new Option(tr('select'), ''), ...names.map(name => new Option(name, name)));
        this.sessions.value = preferred && names.includes(preferred) ? preferred : names.length === 1 ? names[0]! : '';
    }

    private async listSessions(): Promise<void> {
        const id = this.savedConnection(), preferred = this.sessions.value || this.connections.find(row => row.id === id)?.target;
        this.showSessions([]);
        this.showSessions(await this.service.listSessions(id), preferred);
    }

    private async connect(tmux: boolean): Promise<void> {
        const id = this.savedConnection(), target = this.sessions.value;
        if (tmux && !target) throw new Error(tr('select'));
        await this.closeWidget();
        if (this.closed) return;
        this.widget = new TerminalWidget(this.screen, {openTerminal: () => tmux ? this.service.attachSession(id, target) : this.service.openShell(id)},
            key => translateTerminal(key, tmux));
        this.widget.setVisible(this.visible);
        await this.widget.render();
    }

    setVisible(visible: boolean): void { this.visible = visible; this.widget?.setVisible(visible); }

    private savedConnection(): string {
        if (!this.picker.value) throw new Error(tr('save'));
        return this.picker.value;
    }

    private async run(action: () => Promise<void>): Promise<void> {
        if (this.busy || this.closed) return;
        this.busy = this.fields.disabled = true;
        this.status.textContent = tr('busy');
        try { await action(); this.status.textContent = ''; }
        catch (error) { this.status.textContent = error instanceof Error ? error.message : t('terminal.failed'); }
        finally { this.busy = this.fields.disabled = false; }
    }

    private async closeWidget(): Promise<void> {
        const widget = this.widget;
        this.widget = undefined;
        try { await widget?.destroy(); }
        finally { this.screen.replaceChildren(); }
    }

    async destroy(): Promise<void> {
        this.closed = true;
        await this.closeWidget();
    }
}
