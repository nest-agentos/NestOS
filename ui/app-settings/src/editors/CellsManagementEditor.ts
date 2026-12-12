import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {CellCommand, CellReceipt, CellsManagement, ManagedCell, ManagedCellRow} from '@nestos/app-contracts';
import {cellDirectories, describeDirectoryCommand, directoryChanges} from './CellDirectories';
import type {CellsIdentityOverview} from '@nestos/app-contracts/user-permissions';
import type {CellsUsersPort} from './cells-users';
import {CellsConnectionGroup, groupConnections, matchGroups} from './cells-connections';
import type {ProjectRemoteMountPort} from '@nestos/app-contracts/services';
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
    private readonly others = element('section');
    private groups: CellsConnectionGroup[] = [];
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
        page.append(heading, this.status, this.reconcile, this.rows, this.others);
        this.container.replaceChildren(page);
        await this.refresh();
    }

    override async destroy() {
        this.lifetime.abort();
        this.releaseGroups();
        await super.destroy();
    }

    private async refresh() {
        if (!this.waiting && !this.command) this.status.textContent = '';
        this.refreshButton.disabled = true;
        const started = Date.now(), operationId = randomUUID();
        const signal = this.lifetime.signal;
        try {
            const [view, identities] = await Promise.all([this.service.list(signal),
                this.users?.overview(signal).catch(() => undefined)]);
            if (!signal.aborted) this.renderInventory(view, identities);
            log.debug('cells.loaded', {operationId, operation:'cells.list',stage:'read',result:'success',durationMs:Date.now()-started});
        } catch (error) {
            if (!signal.aborted) this.status.textContent = code(error);
            log.warn('cells.loadFailed', {operationId, operation:'cells.list',stage:'read',result:'failure',code:code(error),durationMs:Date.now()-started});
        } finally {this.refreshButton.disabled = false;}
    }

    private releaseGroups() {
        for (const group of this.groups) group.destroy();
        this.groups = [];
    }

    private renderInventory(view: ManagedCellRow[], identities?: CellsIdentityOverview) {
        const panels = (selector: string) => [...this.rows.querySelectorAll<HTMLDetailsElement>(selector),
            ...this.others.querySelectorAll<HTMLDetailsElement>(selector)];
        const opened = new Set(panels('details[open][data-cell-panel]').map(panel => panel.dataset.cellPanel));
        this.releaseGroups();
        const cells = view.filter((row): row is ManagedCell => !('code' in row));
        const {groups, others} = this.assignGroups(cells);
        const first = !this.rows.hasChildNodes() && cells.length === 1;
        this.rows.replaceChildren(...(view.length ? view.map(row => this.renderCell(row, groups.get(row.id), identities)) : [element('p', t('cellsManagement.empty'))]));
        this.renderOthers(others);
        panels('details[data-cell-panel]').forEach(panel => {
            if (opened.has(panel.dataset.cellPanel) || first && panel.dataset.cellPanel?.endsWith(':card')) panel.open = true;
        });
    }

    private assignGroups(cells: ManagedCell[]) {
        const deps = {remote: this.remote, users: this.users, signal: this.lifetime.signal};
        let rest = groupConnections(this.remote);
        const title = t('cellsManagement.usersAndProjects');
        const groups = new Map<string, CellsConnectionGroup[]>();
        for (const cell of cells) {
            const split = matchGroups(rest, [cell.id, cell.service]);
            rest = split.other;
            groups.set(cell.id, split.own.map(nodes => this.track(new CellsConnectionGroup(nodes, deps, title))));
        }
        const others = rest.map(nodes => ({nodes, group: this.track(new CellsConnectionGroup(nodes, deps, title))}));
        return {groups, others};
    }

    private track(group: CellsConnectionGroup) {
        this.groups.push(group);
        return group;
    }

    private renderOthers(others: Array<{group: CellsConnectionGroup; nodes: Array<{serverId?: string; name: string}>}>) {
        this.others.className = 'cells-management__others';
        const nodes = others.map(({group, nodes: members}) => {
            const card = disclosure(members[0].serverId ?? members[0].name, 'other:' + (members[0].serverId ?? members[0].name) + ':card');
            card.className = 'cells-vmm';
            card.append(group.element);
            card.ontoggle = () => { if (card.open) void group.load(); };
            return card;
        });
        this.others.replaceChildren(...(nodes.length ? [element('h3', t('cellsManagement.otherConnections')), ...nodes] : []));
    }

    private renderCell(row: ManagedCellRow, groups: CellsConnectionGroup[] = [], identities?: CellsIdentityOverview) {
        if ('code' in row) return this.renderNotice(row);
        const card = disclosure('', row.id + ':card');
        card.className = 'cells-vmm';
        card.querySelector('summary')!.replaceWith(this.summary(row, cellUsers(row, groups, identities)));
        card.append(this.lifecycle(row), cellDirectories(row, command => this.change(row, command)));
        for (const group of groups) card.append(group.element);
        if (!groups.length) card.append(element('p', t('cellsManagement.noUsersForVmm'), 'cells-vmm__hint'));
        if (row.configurable) card.append(this.settings(row));
        if (row.lastOperation) card.append(this.receiptPanel(row.lastOperation));
        card.ontoggle = () => { if (card.open) for (const group of groups) void group.load(); };
        return card;
    }

    private summary(row: ManagedCell, users: string) {
        const head = element('summary', undefined, 'cells-vmm__summary');
        const state = element('span', stateLabel(row.state), 'cells-management__state');
        state.dataset.state = row.state;
        if (row.enabled && row.state !== 'ready' && row.state !== 'failed') state.dataset.starting = 'true';
        const resources = [row.vcpus === null ? null : row.vcpus + ' vCPU', row.memoryMiB === null ? null : row.memoryMiB + ' MiB'];
        const meta = [...resources, t(row.enabled ? 'cellsManagement.autostartOn' : 'cellsManagement.autostartOff')].filter(Boolean);
        head.append(element('strong', row.id), state, element('span', users, 'cells-vmm__users-line'),
            element('span', meta.join(' · '), 'cells-vmm__meta'));
        return head;
    }

    private renderNotice(row: Exclude<ManagedCellRow, ManagedCell>) {
        const section = element('section', undefined, 'cells-management__row');
        if (!row.targets) return (section.append(element('h3', row.id), element('p', row.code)), section);
        const {id, revision} = row;
        section.append(element('h3', t('cellsManagement.host')), element('p', hostMessage(row.code)), element('p', row.targets.join(' · ')));
        if (revision) section.append(button(t('cellsManagement.startHost'), () => this.change({id, revision}, {action:'start-host'})));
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

/** Lists users bound to the VMM; an unbound VMM belongs to the administrator. */
function cellUsers(row: ManagedCell, groups: CellsConnectionGroup[], identities?: CellsIdentityOverview) {
    const keys = [row.id, row.service, ...groups.map(group => group.serverId)];
    const names = new Set((identities?.nodes ?? []).filter(node => keys.includes(node.serverId))
        .flatMap(node => node.users.map(user => user.userId)));
    return names.size ? [...names].join(', ') : t('cellsManagement.adminOwner');
}

function stateLabel(state: string) {
    if (state === 'ready') return t('cellsManagement.ready');
    if (state === 'stopped') return t('cellsManagement.stopped');
    return state;
}

function element<K extends keyof HTMLElementTagNameMap>(name: K, text?: string, className?: string) {
    const node = document.createElement(name);
    if (text) node.textContent = text;
    if (className) node.className = className;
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
    if (change.action === 'directory')
        return t('cellsManagement.confirmDirectory', {id, summary:describeDirectoryCommand(change)});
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
