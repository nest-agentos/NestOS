import {randomUUID, t} from '@nestos/common';
import type {CodeMcpAdmin, CodeMcpCommand, CodeMcpProject, CodeMcpSettings} from '@nestos/app-contracts';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';
import {element, button, label, errorCode} from './codemcp/elements';
import {CodeMcpVmmPanel} from './codemcp/vmm-panel';

export class CodeMcpSettingsEditor extends BaseSettingsEditor<CodeMcpAdmin> {
    private readonly lifetime = new AbortController();
    private pending?: CodeMcpCommand;
    private commandRunning = false;
    private currentRequest = 0;
    private panel = element('section');
    private status = element('p');
    private secret = element('div');
    private readonly vmm: CodeMcpVmmPanel;

    constructor(container: HTMLElement, service: CodeMcpAdmin, options: EditorOptions) {
        super(container, service, options);
        this.vmm = new CodeMcpVmmPanel(service, this.lifetime.signal);
    }

    async render() {
        this.status.setAttribute('role', 'status');
        const page = element('div');
        page.className = 'settings-page codemcp-settings';
        page.append(element('h2', 'CodeMCP'), button(t('codemcp.refresh'), () => this.openProjects()), this.status, this.secret, this.panel);
        this.container.replaceChildren(page);
        await this.openProjects();
    }
    async destroy() {
        this.lifetime.abort();
        this.secret.replaceChildren();
        await super.destroy();
    }
    private async openProjects() {
        const revision = ++this.currentRequest;
        try {
            const view = await this.service.settings(this.lifetime.signal);
            if (!this.lifetime.signal.aborted && this.currentRequest === revision) this.projects(view);
        } catch (error) {
            if (!this.lifetime.signal.aborted && this.currentRequest === revision) this.message(error);
        }
    }
    private projects(view: CodeMcpSettings) {
        const list = element('ul');
        for (const project of view.projects) list.append(this.projectRow(view, project));
        const credentials = element('ul');
        for (const credential of view.credentials) {
            const row = element('li', [credential.projectId, credential.userId, new Date(credential.expiresAt).toLocaleString()].join(' · '));
            if (credential.revoked) row.append(element('span', ' · ' + t('codemcp.revoked')));
            else row.append(button(t('codemcp.revoke'), async () => {
                if (window.confirm(t('codemcp.confirmRevoke'))) await this.change({action: 'revoke', id: credential.id, operationId: randomUUID()});
            }));
            credentials.append(row);
        }
        this.vmm.set(view.vmm);
        this.panel.replaceChildren(this.feature(view), this.vmm.section, element('h3', t('codemcp.projects')), this.projectForm(view), list,
            element('h3', t('codemcp.credentials')), element('p', t('codemcp.authMode')), credentials);
    }
    private feature(view: CodeMcpSettings) {
        const section = element('section'), enabled = view.feature.enabled;
        const control = button(t(enabled ? 'codemcp.feature.disable' : 'codemcp.feature.enable'), async () => {
            if (enabled && !window.confirm(t('codemcp.feature.confirmDisable'))) return;
            await this.change({action: 'feature', enabled: !enabled, expectedRevision: view.feature.revision, operationId: randomUUID()});
        });
        section.append(element('h3', t(enabled ? 'codemcp.feature.enabled' : 'codemcp.feature.disabled')), control);
        return section;
    }
    private projectForm(view: CodeMcpSettings) {
        const form = element('form'), id = element('input'), source = element('select'), submit = element('button', t('codemcp.bind'));
        id.required = true; id.pattern = '[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,63}'; id.maxLength = 64;
        const assigned = new Set(view.projects.map(project => project.source));
        for (const name of view.sources.filter(name => !assigned.has(name))) source.add(new Option(name, name));
        submit.disabled = !source.options.length;
        form.append(label(t('codemcp.projectId'), id), label(t('codemcp.source'), source), submit);
        form.onsubmit = event => {
            event.preventDefault();
            void this.change({action: 'bind', projectId: id.value, source: source.value, enabled: true, expectedRevision: 0, operationId: randomUUID()});
        };
        return form;
    }
    private projectRow(view: CodeMcpSettings, project: CodeMcpProject) {
        const row = element('li'), user = element('select'), expires = element('input');
        const url = element('code', view.endpoint + '/mcp/codemcp/' + project.projectId);
        row.append(url, element('span', ' · ' + project.source));
        row.append(button(t(project.enabled ? 'codemcp.disable' : 'codemcp.enable'), async () => {
            if (project.enabled && !window.confirm(t('codemcp.confirmDisable'))) return;
            await this.change({action: 'bind', projectId: project.projectId, source: project.source,
                expectedRevision: project.revision, enabled: !project.enabled, operationId: randomUUID()});
        }));
        for (const id of view.users) user.add(new Option(id, id));
        expires.type = 'number'; expires.min = '1'; expires.max = '90'; expires.value = '30'; expires.required = true;
        if (project.enabled && view.users.length) row.append(label(t('codemcp.account'), user), label(t('codemcp.expiryDays'), expires), button(t('codemcp.issue'), async () => {
            if (!expires.reportValidity()) return;
            await this.change({action: 'issue', projectId: project.projectId, userId: user.value, expectedRevision: project.revision,
                expiresInDays: expires.valueAsNumber, operationId: randomUUID()});
        }));
        return row;
    }
    private async change(input: CodeMcpCommand) {
        if (this.commandRunning) return;
        if (this.pending && this.pending.operationId !== input.operationId) return;
        const command = input;
        this.commandRunning = true;
        this.secret.replaceChildren();
        try {
            const receipt = await this.service.command(command, this.lifetime.signal);
            if (this.lifetime.signal.aborted) return;
            this.pending = undefined;
            this.status.textContent = t(receipt.replayed && command.action === 'issue' ? 'codemcp.tokenLost' : 'codemcp.saved');
            if (receipt.token) this.showToken(receipt.token);
            await this.openProjects();
        } catch (error) {
            if (!this.lifetime.signal.aborted) this.failedCommand(command, error);
        } finally {this.commandRunning = false;}
    }
    private failedCommand(command: CodeMcpCommand, error: unknown) {
        this.message(error);
        if (!(error instanceof Error) || !['REVISION_CHANGED', 'SOURCE_ALREADY_BOUND', 'SOURCE_IMMUTABLE', 'PROJECT_DISABLED', 'USER_NOT_ACTIVE', 'CREDENTIAL_NOT_FOUND', 'ADMIN_REQUIRED', 'OPERATION_ID_CONFLICT'].includes(error.message)) {
            this.pending = command;
            this.status.append(button(t('codemcp.reconcile'), () => this.change(command)));
        } else {this.pending = undefined;}
    }
    private showToken(token: string) {
        const input = element('input'); input.value = token; input.readOnly = true; input.size = 44; input.autocomplete = 'off';
        this.secret.append(label(t('codemcp.copyToken'), input), button(t('codemcp.hide'), async () => {this.secret.replaceChildren();}));
        input.focus(); input.select();
    }
    private message(error: unknown) { this.status.textContent = errorCode(error); }
}
