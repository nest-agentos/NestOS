import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {CellCommand, CellReceipt, CellsManagement, ManagedCell, ManagedCellRow} from '@nestos/app-contracts';
import {cellDirectories, directoryChanges} from './CellDirectories';
import {CellsNodeUsersPanel, type CellsUsersPort} from './cells-users';
import type {ProjectRemoteMountPort, RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import {BaseSettingsEditor, type EditorOptions} from '@nestos/ui-common-adapter';

type Target = ManagedCell | Pick<ManagedCell, 'id' | 'revision'>;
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
        const heading = element('header'); heading.className = 'cells-management__header';
        heading.append(element('h2', t('settings.pages.cellsManagement')), this.refreshButton);
        page.append(heading, this.status, this.reconcile, this.rows, this.connections());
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
        if (!this.waiting && !this.command) this.status.textContent = '';
        this.refreshButton.disabled = true;
        const started = Date.now(), operationId = randomUUID();
        const signal = this.lifetime.signal;
        try {
            const view = await this.service.list(signal);
            if (!signal.aborted) this.renderInventory(view);
            log.debug('cells.loaded', {operationId, operation:'cells.list',stage:'read',result:'success',durationMs:Date.now()-started});
        } catch (error) {
            if (!signal.aborted) this.status.textContent = code(error);
            log.warn('cells.loadFailed', {operationId, operation:'cells.list',stage:'read',result:'failure',code:code(error),durationMs:Date.now()-started});
        } finally {this.refreshButton.disabled = false;}
    }

    private renderInventory(view: ManagedCellRow[]) {
        const opened = new Set(Array.from(this.rows.querySelectorAll<HTMLDetailsElement>('details[open][data-cell-panel]'),
            panel => panel.dataset.cellPanel));
        this.rows.replaceChildren(...(view.length ? view.map(row => this.renderCell(row)) : [element('p', t('cellsManagement.empty'))]));
        this.rows.querySelectorAll<HTMLDetailsElement>('details[data-cell-panel]').forEach(panel => {
            if (opened.has(panel.dataset.cellPanel)) panel.open = true;
        });
    }

    private renderCell(row: ManagedCellRow) {
        const section = element('section'); section.className = 'cells-management__row';
        const title = element('h3', row.id);
        if ('code' in row) {
            if (!row.targets) section.append(title, element('p', row.code));
            else {
                const {id, revision} = row;
                section.append(element('h3', t('cellsManagement.host')), element('p', hostMessage(row.code)),
                    element('p', row.targets.join(' · ')));
                if (revision) section.append(button(t('cellsManagement.startHost'),
                    () => this.change({id, revision}, {action:'start-host'})));
            }
            return section;
        }
        const heading = element('header'); heading.className = 'cells-management__header';
        const meta = element('div');
        const state = element('span', stateLabel(row.state)); state.className = 'cells-management__state';
        state.dataset.state = row.state;
        if (row.enabled && row.state !== 'ready' && row.state !== 'failed') state.dataset.starting = 'true';
        const titleRow = element('div'); titleRow.className = 'cells-management__title';
        titleRow.append(title, state);
        const resources = [row.vcpus === null ? null : row.vcpus + ' vCPU', row.memoryMiB === null ? null : row.memoryMiB + ' MiB'];
        const autostart = t(row.enabled ? 'cellsManagement.autostartOn' : 'cellsManagement.autostartOff');
        meta.append(titleRow, element('p', resources.filter(Boolean).join(' · ') || '—'), element('p', autostart));
        heading.append(meta, this.lifecycle(row));
        section.append(heading, cellDirectories(row, layout => this.change(row, {action:'layout', layout})));
        if (row.configurable) section.append(this.settings(row));
        if (row.lastOperation) section.append(this.receiptPanel(row.lastOperation));
        return section;
    }

    private lifecycle(row: ManagedCell) {
        const actions = element('div'); actions.className = 'cells-management__controls';
        const power = row.state === 'stopped' || row.state === 'failed' ? 'start' : 'stop';
        const autostart = row.enabled ? 'disable' : 'enable';
        const powerButton = button(t(`cellsManagement.${power}`), () => this.change(row, {action:power}));
        powerButton.className = 'settings-btn';
        actions.append(powerButton, button(t(`cellsManagement.${autostart}`), () => this.change(row, {action:autostart})));
        return actions;
    }

    private settings(row: ManagedCell) {
        const panel = disclosure(t('cellsManagement.computeUpgrade'), row.id + ':configuration');
        const cpu = numeric(row.vcpus, 1, row.maxVcpus), ram = numeric(row.memoryMiB, 128, row.maxMemoryMiB);
        panel.append(element('p', t('cellsManagement.profile') + ' · ' + row.profile));
        const resources = form(t('cellsManagement.applyResources'), [label(t('cellsManagement.cpu'), cpu), label(t('cellsManagement.memory'), ram)],
            () => this.change(row, {action:'resources',vcpus:cpu.valueAsNumber,memoryMiB:ram.valueAsNumber}));
        const update = () => {
            resources.submit.disabled = cpu.valueAsNumber === row.vcpus && ram.valueAsNumber === row.memoryMiB;
        };
        resources.node.oninput = update; update();
        panel.append(resources.node);
        if (row.upgrades.length) {
            const upgrade = choices(['', ...row.upgrades], '');
            upgrade.required = true;
            upgrade.options[0].textContent = t('cellsManagement.chooseUpgrade');
            panel.append(form(t('cellsManagement.applyUpgrade'), [label(t('cellsManagement.upgrade'), upgrade)],
                () => this.change(row, {action:'upgrade',upgrade:upgrade.value})).node);
        }
        return panel;
    }

    private receiptPanel(receipt: CellReceipt) {
        const panel = disclosure(t('cellsManagement.lastOperation'), receipt.id + ':receipt');
        panel.append(element('p', [receipt.code, receipt.operationId].join(' · ')));
        panel.open = ['failed','unknown'].includes(receipt.state);
        return panel;
    }

    private connections() {
        const group = element('section');
        group.append(element('h3', t('cellsManagement.connections')));
        const nodes = this.remote?.connections().filter(node => (node.protocol ?? 'cells') === 'cells') ?? [];
        if (!nodes.length) group.append(element('p', t('cellsManagement.noConnections')));
        const groups = new Map<string, RemoteFileSystemConfig[]>();
        for (const node of nodes) {
            const key = node.serverId ? 'server:' + node.serverId : 'connection:' + node.id;
            const members = groups.get(key) ?? [];
            members.push(node);
            groups.set(key, members);
        }
        for (const members of groups.values()) group.append(this.connectionGroup(members));
        return group;
    }

    private connectionGroup(nodes: RemoteFileSystemConfig[]) {
        const details = element('details'), permissions = element('div');
        const first = nodes[0];
        const title = nodes.length === 1 ? first.name : (first.serverId ?? first.name) + ' · ' +
            t('cellsManagement.connectionCount', {count:nodes.length});
        details.className = 'cells-management__connections';
        details.append(element('summary', title));
        const connections = nodes.map(node => this.connection(node, details));
        details.append(permissions);
        let panel: CellsNodeUsersPanel | undefined;
        details.ontoggle = () => {
            if (panel) {panel.destroy(); this.panels.delete(panel); panel = undefined;}
            if (!details.open || this.lifetime.signal.aborted) return;
            panel = new CellsNodeUsersPanel(permissions, this.users);
            this.panels.add(panel);
            void Promise.all([panel.load(first, nodes), ...connections.map(load => load())]);
        };
        return details;
    }

    private connection(node: RemoteFileSystemConfig, details: HTMLElement) {
        const overview = element('div'), actions = element('div');
        actions.className = 'cells-management__controls';
        const link = element('a', t('cellsManagement.connectionDetails'));
        link.href = '#/toolbox/cells/' + encodeURIComponent(node.id);
        const toggle = button(t(node.enabled === false ? 'cells.enable' : 'cells.disable'),
            () => void this.toggleConnection(node.id, toggle, overview));
        actions.append(element('strong', node.name), link);
        if (this.remote?.setConnectionEnabled) actions.append(toggle);
        details.append(actions, overview);
        return () => this.loadProjects(node.id, overview);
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
            host.replaceChildren(...(info.mounts.length ? [list] : []));
        } catch (error) {if (!signal.aborted) host.textContent = code(error);}
    }

    private change(row: Target, input: Change) {
        if (this.waiting || this.command) return;
        const message = confirmChange(row, input);
        if (message && !window.confirm(message)) return;
        this.command = {...input, id: row.id, revision: row.revision, operationId: randomUUID()};
        void this.complete(true);
    }

    private async complete(submit: boolean) {
        const command = this.command, signal = this.lifetime.signal;
        if (!command || this.waiting) return;
        this.waiting = true; this.reconcile.hidden = true;
        this.rows.inert = true;
        this.status.textContent = command.id + ' · ' + t('cellsManagement.waiting');
        try {
            let receipt = submit ? await this.service.change(command, signal) : await this.readReceipt(command, signal);
            while (pending(receipt) && !signal.aborted) {
                await new Promise(resolve => setTimeout(resolve, 1000));
                if (signal.aborted) return;
                receipt = await this.readReceipt(command, signal);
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

    private async readReceipt(command: CellCommand, signal: AbortSignal): Promise<CellReceipt> {
        const started = Date.now();
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.service.receipt(command.operationId, signal);
            } catch (error) {
                if (signal.aborted || attempt >= 2 || !(error instanceof TypeError)) throw error;
                log.warn('cells.receiptInterrupted', {operationId:command.operationId, operation:'cells.' + command.action,
                    stage:'receipt', result:'retry', code:'CELLS_RECEIPT_NETWORK_ERROR', durationMs:Date.now()-started});
                await new Promise(resolve => setTimeout(resolve, 1000));
                if (signal.aborted) throw error;
            }
        }
    }

    private async finish(receipt: CellReceipt) {
        this.command = undefined;
        this.status.textContent = [receipt.id, receipt.state === 'succeeded' ? t('cellsManagement.completed') : hostMessage(receipt.code)].join(' · ');
        this.status.title = receipt.operationId;
        await this.refresh();
        if (receipt.action === 'start-host' && receipt.state === 'succeeded') void this.refreshStartingCells();
    }

    private async refreshStartingCells() {
        for (let attempt = 0; attempt < 5; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            if (this.lifetime.signal.aborted || this.command || this.refreshButton.disabled) return;
            if (!this.rows.querySelector('[data-starting]') || this.rows.contains(document.activeElement)) return;
            await this.refresh();
        }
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
function disclosure(label: string, key: string) {
    const node = element('details');
    node.dataset.cellPanel = key;
    node.append(element('summary', label));
    return node;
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
    return {node, submit};
}
function access(readOnly: boolean) {return t(readOnly ? 'cellsManagement.readOnly' : 'cellsManagement.readWrite');}
function code(error: unknown) {
    const message = error instanceof Error ? error.message : '';
    return /^[A-Z_]{3,80}$/.test(message) ? message : 'CELLS_MANAGEMENT_FAILED';
}

function confirmChange(row: Target, change: Change) {
    const id = row.id;
    if (change.action === 'start-host') return t('cellsManagement.confirmHost');
    if (change.action === 'stop') return t('cellsManagement.confirmStop', {id});
    if (change.action === 'layout' && 'layouts' in row)
        return t('cellsManagement.confirmLayout', {id, layout:directoryChanges(row, change.layout)});
    if (change.action === 'upgrade') return t('cellsManagement.confirmUpgrade', {id, version:change.upgrade});
    if (change.action === 'resources') return t('cellsManagement.confirmResources', {id, cpu:change.vcpus, memory:change.memoryMiB});
    return undefined;
}

function hostMessage(code: string) {
    if (code === 'CELLS_NETWORK_FAILED') return t('cellsManagement.networkFailed');
    if (code === 'CELLS_HOST_OFFLINE') return t('cellsManagement.offline');
    if (code === 'CELLS_HOST_UNREACHABLE') return t('cellsManagement.unreachable');
    return code;
}
