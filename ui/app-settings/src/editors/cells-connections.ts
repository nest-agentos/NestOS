import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ProjectRemoteMountPort, RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import {CellsNodeUsersPanel, type CellsUsersPort} from './cells-users';

const log = createModuleLogger('cells-management');

export interface ConnectionDeps {
    remote?: ProjectRemoteMountPort;
    users?: CellsUsersPort;
    signal: AbortSignal;
}

function el<K extends keyof HTMLElementTagNameMap>(name: K, text?: string, className?: string) {
    const node = document.createElement(name);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function failure(error: unknown) {
    const message = error instanceof Error ? error.message : '';
    return /^[A-Z_]{3,80}$/.test(message) ? message : 'CELLS_MANAGEMENT_FAILED';
}

/** Groups Cells connections by server so one VMM maps to one users/projects view. */
export function groupConnections(remote?: ProjectRemoteMountPort): RemoteFileSystemConfig[][] {
    const nodes = remote?.connections().filter(node => (node.protocol ?? 'cells') === 'cells') ?? [];
    const groups = new Map<string, RemoteFileSystemConfig[]>();
    for (const node of nodes) {
        const key = node.serverId ? 'server:' + node.serverId : 'connection:' + node.id;
        groups.set(key, [...(groups.get(key) ?? []), node]);
    }
    return [...groups.values()];
}

/** Splits connection groups into those owned by a VMM id/service and the rest. */
export function matchGroups(groups: RemoteFileSystemConfig[][], keys: string[]) {
    const matched = (group: RemoteFileSystemConfig[]) => Boolean(group[0].serverId && keys.includes(group[0].serverId));
    return {own: groups.filter(matched), other: groups.filter(group => !matched(group))};
}

/** Users, project grants and connections of one server, loaded on demand. */
export class CellsConnectionGroup {
    readonly element = el('section', undefined, 'cells-vmm__users');
    private panel?: CellsNodeUsersPanel;
    private readonly usersHost = el('div');
    private readonly list = el('ul', undefined, 'cells-vmm__connection-list');
    private loaders: Array<() => Promise<void>> = [];

    constructor(private readonly nodes: RemoteFileSystemConfig[], private readonly deps: ConnectionDeps, private readonly title: string) {
        const details = el('details', undefined, 'cells-vmm__connections');
        details.append(el('summary', t('cellsManagement.connectionsTitle', {count: nodes.length})), this.list);
        this.loaders = nodes.map(node => this.renderConnection(node));
        this.element.append(this.usersHost, details);
        details.ontoggle = () => { if (details.open) void Promise.all(this.loaders.map(load => load())); };
    }

    get serverId(): string {
        return this.nodes[0]?.serverId ?? '';
    }

    load(): Promise<void> {
        this.panel?.destroy();
        this.panel = new CellsNodeUsersPanel(this.usersHost, this.deps.users, this.title);
        return this.panel.load(this.nodes[0], this.nodes);
    }

    destroy(): void {
        this.panel?.destroy();
        this.panel = undefined;
    }

    private renderConnection(node: RemoteFileSystemConfig) {
        const item = el('li'), overview = el('div'), row = el('div', undefined, 'cells-management__controls');
        const link = el('a', t('cellsManagement.connectionDetails'));
        link.href = '#/toolbox/cells/' + encodeURIComponent(node.id);
        row.append(el('strong', node.name), link);
        if (this.deps.remote?.setConnectionEnabled) row.append(this.toggle(node.id, overview));
        item.append(row, overview);
        this.list.append(item);
        return () => this.loadMounts(node.id, overview);
    }

    private toggle(id: string, overview: HTMLElement) {
        const current = () => this.deps.remote?.connections().find(value => value.id === id);
        const button = el('button', t(current()?.enabled === false ? 'cells.enable' : 'cells.disable'), 'settings-btn settings-btn--secondary');
        button.type = 'button';
        button.onclick = () => void this.setEnabled(id, button, overview);
        return button;
    }

    private async setEnabled(id: string, control: HTMLButtonElement, overview: HTMLElement) {
        const {signal, remote} = this.deps;
        const node = remote?.connections().find(value => value.id === id);
        if (!node || !remote?.setConnectionEnabled || !window.confirm(t('cellsManagement.confirmConnection', {id: node.name}))) return;
        const enabled = node.enabled === false, started = Date.now(), operationId = randomUUID();
        const context = {operation: 'cells.connection.toggle', operationId, stage: 'commit'};
        control.disabled = true;
        try {
            await remote.setConnectionEnabled(id, enabled, {signal, timeoutMs: 5000});
            if (signal.aborted) return;
            log.info('cells.connection.changed', {...context, result: 'success', durationMs: Date.now() - started});
            control.textContent = t(enabled ? 'cells.disable' : 'cells.enable');
            await this.loadMounts(id, overview);
        } catch (error) {
            if (!signal.aborted) overview.textContent = failure(error);
            log.warn('cells.connection.failed', {...context, result: 'failure', code: failure(error), durationMs: Date.now() - started});
        } finally { control.disabled = false; }
    }

    private async loadMounts(id: string, host: HTMLElement) {
        const {signal, remote} = this.deps;
        if (!remote) return;
        try {
            const info = await remote.nodeOverview(id, {signal});
            if (signal.aborted) return;
            const list = el('ul');
            for (const row of info.mounts) {
                const mode = t(row.access === 'ro' ? 'cellsManagement.readOnly' : 'cellsManagement.readWrite');
                list.append(el('li', [row.projectName, row.root, mode].join(' · ')));
            }
            host.replaceChildren(...(info.mounts.length ? [list] : []));
        } catch (error) { if (!signal.aborted) host.textContent = failure(error); }
    }
}
