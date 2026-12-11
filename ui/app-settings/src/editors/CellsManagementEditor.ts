import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {CellCommand, CellReceipt, CellsManagement, ManagedCell, ManagedCellRow} from '@nestos/app-contracts';
import {CellsNodeUsersPanel, type CellsUsersPort} from './cells-users';
import type {ProjectRemoteMountPort, RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';

type Change = CellCommand extends infer Command ? Command extends CellCommand ? Omit<Command, 'id' | 'operationId' | 'revision'> : never : never;
const log = createModuleLogger('cells-management');
const pending = (receipt: CellReceipt) => ['queued','running'].includes(receipt.state);

export class CellsManagementEditor extends BaseSettingsEditor<CellsManagement> {
    private readonly lifetime = new AbortController();
    private readonly rows = element('section');
    private readonly status = element('p');
    private readonly refreshButton = button(t('cellsManagement.refresh'), () => void this.refresh());
    private readonly reconcile = button(t('cellsManagement.reconcile'), () => void this.complete(false));
    private readonly panels = new Set<CellsNodeUsersPanel>();
    private command?: CellCommand;
    private waiting = false;

    constructor(container: HTMLElement, service: CellsManagement, options: EditorOptions, private readonly remote?: ProjectRemoteMountPort, private readonly users?: CellsUsersPort) {
        super(container, service, options);
    }

    async render() {
        const page = element('div'); page.className = 'settings-page cells-management';
        this.status.setAttribute('role', 'status');
        this.reconcile.hidden = true;
        page.append(element('h2', t('settings.pages.cellsManagement')), this.refreshButton, this.reconcile, this.status, this.rows, this.connections());
        this.container.replaceChildren(page);
        await this.refresh();
    }

    override async destroy() {
        this.lifetime.abort();
        for (const panel of this.panels) panel.destroy();
        this.panels.clear();
        await super.destroy();
    }

    private async refresh() {
        this.refreshButton.disabled = true;
        const started = Date.now(), operationId = randomUUID();
        const signal = this.lifetime.signal;
        try {
            const view = await this.service.list(signal);
            if (!signal.aborted) this.rows.replaceChildren(...(view.length ? view.map(row => this.renderCell(row)) : [element('p', t('cellsManagement.empty'))]));
            log.debug('cells.loaded', {operationId, operation:'cells.list',stage:'read',result:'success',durationMs:Date.now()-started});
        } catch (error) {
            if (!signal.aborted) this.status.textContent = code(error);
            log.warn('cells.loadFailed', {operationId, operation:'cells.list',stage:'read',result:'failure',code:code(error),durationMs:Date.now()-started});
        } finally {this.refreshButton.disabled = false;}
    }

    private renderCell(row: ManagedCellRow) {
        const section = element('section'); section.className = 'cells-management__row';
        section.append(element('h3', row.id));
        if ('code' in row) {
            section.append(element('p', row.code));
            return section;
        }
        const details = element('dl');
        const runningLabel = stateLabel(row.state);
        appendPair(details, t('cellsManagement.runtime'), runningLabel);
        appendPair(details, t('cellsManagement.autostart'), t(row.enabled ? 'cellsManagement.enabled' : 'cellsManagement.disabled'));
        appendPair(details, t('cellsManagement.profile'), row.profile);
        appendPair(details, t('cellsManagement.resources'), [row.vcpus === null ? null : row.vcpus + ' vCPU', row.memoryMiB === null ? null : row.memoryMiB + ' MiB'].filter(Boolean).join(' · ') || '—');
        section.append(details, this.lifecycle(row), exportList(row.exports));
        if (row.configurable) section.append(this.settings(row));
        if (row.lastOperation) {
            const receipt = row.lastOperation;
            section.append(element('p', [t('cellsManagement.lastOperation'), receipt.code, receipt.operationId].join(' · ')));
        }
        return section;
    }

    private lifecycle(row: ManagedCell) {
        const actions = element('div'); actions.className = 'cells-management__controls';
        const lifecycle: Array<'enable' | 'disable' | 'start' | 'stop'> = [row.enabled ? 'disable' : 'enable','start','stop'];
        for (const action of lifecycle) {
            const item = button(t(`cellsManagement.${action}`), () => this.change(row, {action}));
            actions.append(item);
        }
        return actions;
    }

    private settings(row: ManagedCell) {
        const panel = element('details'); panel.append(element('summary', t('cellsManagement.configuration')));
        const cpu = numeric(row.vcpus, 1, row.maxVcpus), ram = numeric(row.memoryMiB, 128, row.maxMemoryMiB);
        panel.append(form(t('cellsManagement.applyResources'), [label(t('cellsManagement.cpu'), cpu), label(t('cellsManagement.memory'), ram)],
            () => this.change(row, {action:'resources',vcpus:cpu.valueAsNumber,memoryMiB:ram.valueAsNumber})));
        const layouts = Object.keys(row.layouts);
        if (layouts.length && row.directories.length === 1) panel.append(this.layoutForm(row, layouts));
        const upgrade = choices(row.upgrades, '');
        if (row.upgrades.length) panel.append(form(t('cellsManagement.applyUpgrade'), [label(t('cellsManagement.upgrade'), upgrade)],
            () => this.change(row, {action:'upgrade',upgrade:upgrade.value})));
        return panel;
    }

    private layoutForm(row: ManagedCell, layouts: string[]) {
        const current = row.directories[0];
        const control = choices([...new Set([current, ...layouts])], current);
        const preview = exportList(row.layouts[current] ?? row.exports);
        const layout = form(t('cellsManagement.applyLayout'), [label(t('cellsManagement.layout'), control), preview],
            () => this.change(row, {action:'layout', layout:control.value}));
        control.onchange = () => preview.replaceChildren(...Array.from(exportList(row.layouts[control.value] ?? row.exports).childNodes));
        return layout;
    }

    private connections() {
        const group = element('section');
        group.append(element('h3', t('cellsManagement.connections')));
        const nodes = this.remote?.connections().filter(node => (node.protocol ?? 'cells') === 'cells') ?? [];
        if (!nodes.length) group.append(element('p', t('cellsManagement.noConnections')));
        for (const node of nodes) group.append(this.connection(node));
        return group;
    }

    private connection(node: RemoteFileSystemConfig) {
        const details = element('details');
        const overview = element('div'), permissions = element('div');
        const link = element('a', t('cellsManagement.connectionDetails'));
        link.href = '#/toolbox/cells/' + encodeURIComponent(node.id);
        const current = this.remote?.connections().find(value => value.id === node.id);
        const summary = element('summary', node.name);
        const toggle = button(t(current?.enabled === false ? 'cells.enable' : 'cells.disable'),
            () => void this.toggleConnection(node.id, toggle, overview));
        details.append(summary, link);
        if (this.remote?.setConnectionEnabled) details.append(toggle);
        details.append(overview, permissions);
        let panel: CellsNodeUsersPanel | undefined;
        details.ontoggle = () => {
            if (panel) {panel.destroy(); this.panels.delete(panel); panel = undefined;}
            if (!details.open || this.lifetime.signal.aborted) return;
            panel = new CellsNodeUsersPanel(permissions, this.users);
            this.panels.add(panel);
            void Promise.all([this.loadProjects(node.id, overview), panel.load(node)]);
        };
        return details;
    }

    private async toggleConnection(id: string, control: HTMLButtonElement, overview: HTMLElement) {
        const signal = this.lifetime.signal, remote = this.remote;
        const node = remote?.connections().find(value => value.id === id);
        if (!node || !remote?.setConnectionEnabled || !window.confirm(t('cellsManagement.confirmConnection', {id:node.name}))) return;
        const enabled = node.enabled === false, started = Date.now(), operationId = randomUUID();
        const context = {operation:'cells.connection.toggle',operationId,stage:'commit'};
        control.disabled = true;
        try {
            await remote.setConnectionEnabled(id, enabled, {signal, timeoutMs:5000});
            if (signal.aborted) return;
            log.info('cells.connection.changed',{...context,result:'success',durationMs:Date.now()-started});
            control.textContent = t(enabled ? 'cells.disable' : 'cells.enable');
            await this.loadProjects(id, overview);
        } catch (error) {
            if (!signal.aborted) overview.textContent = code(error);
            log.warn('cells.connection.failed',{...context,result:'failure',code:code(error),durationMs:Date.now()-started});
        } finally {control.disabled = false;}
    }

    private async loadProjects(id: string, host: HTMLElement) {
        const signal = this.lifetime.signal;
        if (!this.remote) return;
        try {
            const info = await this.remote.nodeOverview(id, {signal});
            if (signal.aborted) return;
            const list = element('ul');
            for (const row of info.mounts) list.append(element('li', [row.projectName, row.root, access(row.access === 'ro')].join(' · ')));
            host.replaceChildren(info.mounts.length ? list : element('p', t('cellsManagement.noProjects')));
        } catch (error) {if (!signal.aborted) host.textContent = code(error);}
    }

    private change(row: ManagedCell, input: Change) {
        if (this.waiting || this.command) return;
        if (!window.confirm(t('cellsManagement.confirm', {id:row.id}))) return;
        this.command = {...input, id: row.id, revision: row.revision, operationId: randomUUID()};
        void this.complete(true);
    }

    private async complete(submit: boolean) {
        const command = this.command, signal = this.lifetime.signal;
        if (!command || this.waiting) return;
        this.waiting = true; this.reconcile.hidden = true;
        this.rows.inert = true;
        this.status.textContent = t('cellsManagement.waiting');
        try {
            let receipt = submit ? await this.service.change(command, signal) : await this.service.receipt(command.operationId, signal);
            while (pending(receipt) && !signal.aborted) {
                await new Promise(resolve => setTimeout(resolve, 1000));
                if (signal.aborted) return;
                receipt = await this.service.receipt(command.operationId, signal);
            }
            if (!signal.aborted) await this.finish(receipt);
        } catch (error) {
            if (signal.aborted) return;
            const reason = code(error);
            this.status.textContent = reason + ' · ' + command.operationId;
            if (['CELLS_OPERATION_NOT_FOUND','CELLS_OPERATION_BUSY','CELLS_COMMAND_INVALID','CELLS_TARGET_NOT_AUTHORIZED'].includes(reason)) this.command = undefined;
            else this.reconcile.hidden = false;
        } finally {this.waiting = false; this.rows.inert = false;}
    }

    private async finish(receipt: CellReceipt) {
        this.command = undefined;
        this.status.textContent = [receipt.state === 'succeeded' ? t('cellsManagement.completed') : receipt.code, receipt.operationId].join(' · ');
        await this.refresh();
    }
}

function stateLabel(state: string) {
    if (state === 'ready') return t('cellsManagement.ready');
    if (state === 'stopped') return t('cellsManagement.stopped');
    return state;
}

function element<K extends keyof HTMLElementTagNameMap>(name: K, text?: string) {
    const node = document.createElement(name);
    if (text) node.textContent = text;
    return node;
}
function button(text: string, click: () => void) {
    const node = element('button', text); node.type = 'button'; node.className = 'settings-btn settings-btn--secondary';
    node.onclick = click;
    return node;
}
function appendPair(target: HTMLDListElement, key: string, value: string) {
    target.append(element('dt', key), element('dd', value));
}
function label(text: string, input: HTMLElement) {
    const node = element('label', text); node.append(input); return node;
}
function numeric(value: number | null, min: number, max: number) {
    const node = element('input'); node.type = 'number'; node.required = true;
    node.min = String(min); node.max = String(max); node.value = value === null ? '' : String(value);
    return node;
}
function choices(entries: string[], value: string) {
    const node = element('select');
    for (const item of entries) node.add(new Option(item,item,false,item === value));
    return node;
}
function form(text: string, fields: HTMLElement[], apply: () => void) {
    const node = element('form'), submit = element('button', text);
    submit.type = 'submit'; submit.className = 'settings-btn';
    node.append(...fields, submit); node.onsubmit = event => {event.preventDefault(); apply();};
    return node;
}
function access(readOnly: boolean) {return t(readOnly ? 'cellsManagement.readOnly' : 'cellsManagement.readWrite');}
function exportList(rows: ManagedCell['exports']) {
    const list = element('ul'); list.setAttribute('aria-label', t('cellsManagement.exports'));
    for (const row of rows) list.append(element('li', [row.hostPath + ' → ' + row.guestPath, access(row.readOnly)].join(' · ')));
    if (!rows.length) list.append(element('li', t('cellsManagement.noExports')));
    return list;
}
function code(error: unknown) {
    const message = error instanceof Error ? error.message : '';
    return /^[A-Z_]{3,80}$/.test(message) ? message : 'CELLS_MANAGEMENT_FAILED';
}
