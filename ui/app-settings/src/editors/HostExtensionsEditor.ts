import {showHostAudit} from './host-audit-view';
import {randomUUID, t} from '@nestos/common';
import {HOST_EXTENSIONS_ENDPOINT, type HostExtensionAction, type HostExtensionAdmin, type HostExtensionReceipt, type HostExtensionView} from '@nestos/app-contracts';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';

type Invoke = {kind: 'nestos.extension.invoke'; id: string; method: 'GET' | 'POST'; resource: string; input: unknown};

export class HostExtensionsEditor extends BaseSettingsEditor<HostExtensionAdmin> {
    private readonly lifetime = new AbortController();
    private readonly status = document.createElement('p');
    private readonly list = document.createElement('section');
    private readonly content = document.createElement('section');
    private frame?: {node: HTMLIFrameElement; extension: string; controller: AbortController};
    private auditSource?: AbortController;
    private running = false;
    private pending?: () => Promise<HostExtensionReceipt>;
    constructor(container: HTMLElement, service: HostExtensionAdmin, options: EditorOptions, private readonly auditOnly = false) {super(container, service, options);}

    async render() {
        const page = document.createElement('div');
        page.className = 'settings-page'; this.status.setAttribute('role', 'status');
        const heading = document.createElement('h2'); heading.textContent = t(this.auditOnly ? 'settings.pages.audit' : 'extensions.title');
        const file = document.createElement('input'); file.type = 'file'; file.accept = '.json';
        const label = document.createElement('label'); label.textContent = t('extensions.bundle') + ' '; label.append(file);
        page.append(heading);
        if (!this.auditOnly) page.append(label, makeButton(t('extensions.import'), () => this.install(file)));
        page.append(this.status, this.list, this.content);
        this.container.replaceChildren(page);
        window.addEventListener('message', this.onMessage, {signal: this.lifetime.signal});
        await this.refresh();
    }
    override async destroy() {this.closeFrame(); this.lifetime.abort(); await super.destroy();}
    private async refresh() {
        try {
            const entries = await this.service.list(this.lifetime.signal);
            if (this.lifetime.signal.aborted) return;
            if (this.auditOnly) return this.showAudit(entries);
            this.list.replaceChildren(...entries.map(view => this.row(view)));
        } catch (error) {if (!this.lifetime.signal.aborted) this.display(error);}
    }
    private async showAudit(entries: HostExtensionView[]) {
        const available = entries.filter(view => view.pages.some(page => page.id === 'audit'));
        const sources = available.map(view => makeButton(view.title, () => this.openFrame(view.id, 'audit', view.title)));
        if (this.service.audit) sources.unshift(makeButton(t('hostAudit.title'), () => this.openHostAudit()));
        this.list.replaceChildren(...sources);
        if (available.length === 1) return this.openFrame(available[0].id, 'audit', available[0].title);
        if (this.service.audit) return this.openHostAudit();
        if (!sources.length) this.status.textContent = t('extensions.noAuditSources');
    }
    private async openHostAudit() {
        this.closeFrame();
        this.auditSource = new AbortController();
        this.content.classList.add('host-audit');
        if (this.service.audit) showHostAudit(this.content, this.service.audit, this.auditSource.signal);
    }
    private async install(input: HTMLInputElement) {
        const file = input.files?.[0];
        if (!file || this.pending || this.running) return;
        const id = randomUUID();
        await this.run(() => this.service.install(file, id, this.lifetime.signal));
        input.value = '';
    }
    private row(view: HostExtensionView) {
        const section = document.createElement('section');
        const heading = document.createElement('h3'); heading.textContent = `${view.title} · ${view.version}`;
        const state = document.createElement('p'); state.textContent = [t(view.state === 'enabled' && !view.ready ? 'extensions.starting' : STATUS[view.state]), view.code ?? ''].filter(Boolean).join(' · ');
        section.append(heading, state);
        for (const page of view.pages) section.append(makeButton(page.title, () => this.openFrame(view.id, page.id, page.title)));
        if (view.state !== 'removing') {
            const action = view.state === 'enabled' ? 'disable' : 'enable';
            section.append(makeButton(t(ACTIONS[action]), () => this.command(view.id, action)));
        }
        section.append(makeButton(t('extensions.remove'), () => this.command(view.id, 'remove')));
        return section;
    }
    private async command(id: string, action: HostExtensionAction) {
        if (this.pending || this.running || action === 'remove' && !window.confirm(t('extensions.confirmRemove'))) return;
        if (action !== 'enable' && this.frame?.extension === id) this.closeFrame();
        const operationId = randomUUID();
        await this.run(() => this.service.control(id, action, operationId, this.lifetime.signal));
    }
    private async run(action: () => Promise<HostExtensionReceipt>) {
        if (this.running) return;
        this.running = true;
        try {
            const result = await action();
            this.pending = undefined;
            this.status.textContent = result.result === 'succeeded' ? t('extensions.completed') : result.code;
            await this.refresh();
        } catch (error) {
            if (this.lifetime.signal.aborted) return;
            this.display(error); this.pending = action;
            this.status.append(makeButton(t('extensions.reconcile'), () => this.run(action)));
        } finally {this.running = false;}
    }
    private async openFrame(id: string, page: string, title: string) {
        this.closeFrame();
        const node = document.createElement('iframe'); node.title = title;
        node.sandbox.add('allow-scripts'); node.referrerPolicy = 'no-referrer';
        node.style.cssText = 'width:100%;min-height:65vh;border:0;';
        node.src = `${HOST_EXTENSIONS_ENDPOINT}/${encodeURIComponent(id)}/page/${encodeURIComponent(page)}`;
        this.frame = {node, extension: id, controller: new AbortController()};
        this.content.append(node);
    }
    private closeFrame() {
        this.frame?.controller.abort(); this.frame = undefined;
        this.auditSource?.abort(); this.auditSource = undefined;
        this.content.replaceChildren();
    }
    private onMessage = (event: MessageEvent) => {
        const frame = this.frame;
        if (!frame || event.source !== frame.node.contentWindow || event.origin !== 'null' || !isInvoke(event.data)) return;
        const {id, method, resource, input} = event.data;
        const target = frame.node.contentWindow;
        void this.service.invoke(frame.extension, method, resource, input, frame.controller.signal).then(
            result => {if (this.frame === frame) target?.postMessage({kind: 'nestos.extension.reply', id, result}, '*');},
            error => {if (this.frame === frame) target?.postMessage({kind: 'nestos.extension.reply', id, error: message(error)}, '*');});
    };
    private display(error: unknown) {this.status.textContent = message(error);}
}
const STATUS = {enabled:'extensions.enabled', disabled:'extensions.disabled', removing:'extensions.removing'} as const;
const ACTIONS = {enable:'extensions.enable', disable:'extensions.disable'} as const;
function makeButton(label: string, click: () => Promise<void>) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'settings-btn';
    button.textContent = label; button.onclick = () => void click(); return button;
}
function message(error: unknown) {return error instanceof Error ? error.message : 'EXTENSION_OPERATION_FAILED';}
function isInvoke(value: unknown): value is Invoke {
    const call = value as Partial<Invoke> | undefined;
    return call?.kind === 'nestos.extension.invoke' && typeof call.id === 'string' && call.id.length <= 64
        && (call.method === 'GET' || call.method === 'POST') && typeof call.resource === 'string' && call.resource.length <= 2048;
}
