import {t} from '@nestos/common';
import type {CodeMcpAdmin, CodeMcpAuditFilter, CodeMcpAuditPage} from '@nestos/app-contracts';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';
import {element, button, label, errorCode} from './codemcp/elements';
const results = ['accepted', 'success', 'error', 'unknown', 'aborted'] as const;

export class CodeMcpAuditEditor extends BaseSettingsEditor<CodeMcpAdmin> {
    private readonly lifetime = new AbortController();
    private readonly output = element('section');
    private readonly status = element('p');
    private read = 0;
    private filter: CodeMcpAuditFilter = {};
    constructor(container: HTMLElement, service: CodeMcpAdmin, options: EditorOptions) {super(container, service, options);}
    async render() {
        const page = element('div'); page.className = 'settings-page codemcp-audit';
        this.status.setAttribute('role', 'status');
        page.append(element('h2', t('codemcp.audit')), element('h3', 'CodeMCP'), this.form(), this.status, this.output);
        this.container.replaceChildren(page);
        await this.load(this.filter);
    }
    async destroy() {this.lifetime.abort(); await super.destroy();}
    private form() {
        const form = element('form'), ip = element('input'), project = element('input'), result = element('select'), time = element('select');
        form.className = 'codemcp-audit__filters';
        ip.value = this.filter.ip ?? ''; ip.maxLength = 64;
        project.value = this.filter.projectId ?? ''; project.maxLength = 64;
        result.add(new Option(t('codemcp.audit.result.all'), ''));
        for (const value of results) result.add(new Option(t(`codemcp.audit.result.${value}`), value));
        for (const days of [0, 1, 7] as const) time.add(new Option(t(`codemcp.audit.time.${days}`), String(days)));
        form.append(label('IP', ip), label(t('codemcp.projectId'), project), label(t('codemcp.audit.result'), result),
            label(t('codemcp.audit.time'), time), element('button', t('codemcp.audit.filter')));
        form.onsubmit = event => {
            event.preventDefault();
            const from = Number(time.value) ? Date.now() - Number(time.value) * 86_400_000 : undefined;
            void this.load({ip: ip.value.trim() || undefined, projectId: project.value.trim() || undefined, result: result.value || undefined, from});
        };
        return form;
    }
    private async load(filter: CodeMcpAuditFilter) {
        const read = ++this.read;
        this.filter = filter; this.status.textContent = '';
        try {
            const page = await this.service.audit(filter, this.lifetime.signal);
            if (!this.lifetime.signal.aborted && read === this.read) this.show(page, filter);
        } catch (error) {if (!this.lifetime.signal.aborted && read === this.read) this.status.textContent = errorCode(error);}
    }
    private show(page: CodeMcpAuditPage, filter: CodeMcpAuditFilter) {
        const {before: _before, water: _water, ...criteria} = filter;
        const nodes: HTMLElement[] = [button(t('codemcp.refresh'), () => this.load(criteria))];
        if (criteria.ip) nodes.push(button(t('codemcp.allIps'), () => this.load({...criteria, ip: undefined})));
        for (const group of page.groups) {
            nodes.push(criteria.ip ? element('h3', group.ip) : button(group.ip, () => this.load({...criteria, ip: group.ip, water: page.water})));
            nodes.push(auditTable(group.recent));
        }
        if (!page.groups.length) nodes.push(element('p', t('codemcp.emptyAudit')));
        if (page.next) nodes.push(button(t('codemcp.next'), () => this.load({...criteria, before: page.next, water: page.water})));
        this.output.replaceChildren(...nodes);
    }
}

function auditTable(rows: CodeMcpAuditPage['groups'][number]['recent']) {
    const scroll = element('div'); scroll.className = 'codemcp-audit__records';
    const table = element('table');
    scroll.append(table);
    const header = table.createTHead().insertRow();
    for (const label of ['time', 'account', 'project', 'operation', 'result', 'duration', 'requestId'] as const) header.append(element('th', t(`codemcp.audit.column.${label}`)));
    const body = table.createTBody();
    for (const row of rows) {
        const tr = body.insertRow();
        const result = results.find(value => value === row.result);
        for (const value of [new Date(row.time).toLocaleString(), row.userId || '—', row.projectId || '—', row.operation + ' · ' + row.stage,
            (result ? t(`codemcp.audit.result.${result}`) : row.result) + ' · ' + row.code, row.durationMs + ' ms', row.requestId]) tr.insertCell().textContent = value;
    }
    return scroll;
}
