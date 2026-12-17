import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ProjectRemoteMountPort, ToolboxNavigation} from '@nestos/app-contracts/services';
import type {CellsIdentityManagement, CellsIdentityOverview} from '@nestos/app-contracts/user-permissions';
import type {MenuItem} from '@nestos/ui-common-adapter';
import type {VFSNodeUI} from '@nestos/vfs-ui';

const log = createModuleLogger('toolbox-cells');

export interface CellUserDisplay {
    label: string;
    searchText: string;
}

/** Resolves per-Cell user bindings without blocking initial toolbox rendering. */
export class CellsUserDirectory {
    private overview?: CellsIdentityOverview;
    private readAbort?: AbortController;
    private hasNodes = false;

    constructor(private readonly port?: Pick<CellsIdentityManagement, 'overview'>) {}

    invalidate(navigation: ToolboxNavigation): void {
        this.cancel();
        this.overview = undefined;
        const cells = navigation.directories.find(directory => directory.path === '/cells');
        // An incomplete snapshot cannot rule out nodes loaded by the live file view.
        this.hasNodes = !cells || !!cells.stale || cells.nodes.some(node => node.path !== '/cells/manage');
    }

    sync(visible: boolean, parentSignal: AbortSignal, onUpdated: () => void): void {
        if (!visible || !this.hasNodes) {this.cancel(); return;}
        if (!this.overview && !this.readAbort) void this.reload(parentSignal, onUpdated);
    }

    private async reload(parentSignal: AbortSignal, onUpdated: () => void): Promise<void> {
        if (!this.port || parentSignal.aborted) return;
        const controller = this.readAbort = new AbortController();
        const onParentAbort = () => controller.abort();
        parentSignal.addEventListener('abort', onParentAbort, {once: true});
        const started = performance.now(), operationId = randomUUID();
        try {
            const next = await this.port.overview(controller.signal);
            if (controller.signal.aborted) return;
            this.overview = next;
            log.debug('cells.users.loaded', {operation: 'toolbox.cells.users', operationId, stage: 'read',
                result: 'success', nodeCount: next.nodes.length, durationMs: Math.round(performance.now() - started)});
            onUpdated();
        } catch (error) {
            if (!controller.signal.aborted) {
                log.warn('cells.users.failed', {operation: 'toolbox.cells.users', operationId, stage: 'read',
                    result: 'failure', code: safeCode(error, 'CELLS_USERS_READ_FAILED'), durationMs: Math.round(performance.now() - started)});
            }
        } finally {
            if (this.readAbort === controller) this.readAbort = undefined;
            parentSignal.removeEventListener('abort', onParentAbort);
        }
    }

    summaryFor(connectionId: string, custom: Record<string, unknown>): CellUserDisplay {
        const matched = this.findMappedUsers(connectionId, typeof custom.cellsServerId === 'string' ? custom.cellsServerId : undefined);
        if (matched && matched.users.length) {
            const names = matched.users.map(u => u.userId);
            const key = matched.mode === 'shared' ? 'cells.sharedUserSummary' : 'cells.userSummary';
            return {
                label: t(key, {users: names.join(', ')}),
                searchText: matched.users.flatMap(u => [u.userId, u.principalId]).join(' '),
            };
        }
        const principal = typeof custom.cellsPrincipal === 'string' ? custom.cellsPrincipal : '';
        if (principal) return {label: t('cells.principalSummary', {principal}), searchText: principal};
        return {label: '', searchText: ''};
    }

    private cancel(): void {this.readAbort?.abort(); this.readAbort = undefined;}
    destroy(): void {this.cancel(); this.overview = undefined;}

    private findMappedUsers(connectionId: string, serverId?: string) {
        if (!this.overview) return undefined;
        for (const node of this.overview.nodes) {
            const direct = node.users.filter(u => u.connectionId === connectionId);
            if (direct.length) return {mode: node.mode, users: direct};
        }
        if (serverId) {
            const byServer = this.overview.nodes.find(node => node.serverId === serverId);
            if (byServer?.users.length) return {mode: byServer.mode, users: byServer.users};
        }
        return undefined;
    }
}

export function isCellNodeEnabled(path: string, remote?: ProjectRemoteMountPort, custom?: Record<string, unknown>): boolean {
    if (path === '/cells/manage' || !path.startsWith('/cells/')) return false;
    const connectionId = decodeURIComponent(path.slice('/cells/'.length));
    const saved = remote?.connections().find(item => item.id === connectionId);
    if (saved) return saved.enabled !== false;
    return custom?.cellsEnabled !== false;
}

export async function refreshCellNode(remote: ProjectRemoteMountPort, connectionId: string, signal: AbortSignal, onDone: () => void): Promise<void> {
    const operationId = randomUUID(), started = performance.now();
    const context = {operation: 'cells.refresh', operationId, connectionId, stage: 'check'};
    try {
        await remote.checkConnection(connectionId, {signal, timeoutMs: 10000});
        if (!signal.aborted) {
            log.info('cells.refresh.completed', {...context, result: 'success', durationMs: Math.round(performance.now() - started)});
            onDone();
        }
    } catch (error) {
        log.warn('cells.refresh.failed', {...context, result: 'failure', code: safeCode(error, 'CELLS_CHECK_FAILED'),
            durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

export async function toggleCellNode(remote: ProjectRemoteMountPort, connectionId: string, enabled: boolean, signal: AbortSignal, onDone: () => void): Promise<void> {
    if (!remote.setConnectionEnabled) return;
    const operationId = randomUUID(), started = performance.now();
    const context = {operation: 'cells.toggle', operationId, connectionId, enabled, stage: 'commit'};
    try {
        await remote.setConnectionEnabled(connectionId, enabled, {signal, timeoutMs: 5000});
        if (!signal.aborted) {
            log.info('cells.toggle.completed', {...context, result: 'success', durationMs: Math.round(performance.now() - started)});
            onDone();
        }
    } catch (error) {
        log.warn('cells.toggle.failed', {...context, result: 'failure', code: safeCode(error, 'CELLS_TOGGLE_FAILED'),
            durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

export function buildCellContextMenu(
    item: VFSNodeUI,
    remote: ProjectRemoteMountPort | undefined,
    controls: {signal: AbortSignal; scheduleRefresh(): void; openOverview(): Promise<void>},
): MenuItem<VFSNodeUI>[] {
    if (!remote || item.id === '/cells/manage' || !item.id.startsWith('/cells/')) return [];
    const connectionId = decodeURIComponent(item.id.slice('/cells/'.length));
    const enabled = isCellNodeEnabled(item.id, remote, item.metadata.custom);
    const items: MenuItem<VFSNodeUI>[] = [];
    if (remote.setConnectionEnabled) {
        items.push({
            id: enabled ? 'disable-cell' : 'enable-cell',
            label: t(enabled ? 'cells.disable' : 'cells.enable'),
            onClick: () => { void toggleCellNode(remote, connectionId, !enabled, controls.signal, controls.scheduleRefresh).catch(error => alert(String(error))); },
        });
    }
    items.push({
        id: 'refresh-cell',
        label: t('cells.refreshConnection'),
        disabled: !enabled,
        onClick: () => { void refreshCellNode(remote, connectionId, controls.signal, controls.scheduleRefresh).catch(error => alert(String(error))); },
    });
    if (remote.removeConnection) {
        items.push({
            id: 'remove-cell',
            label: t('cells.remove'),
            onClick: () => {
                if (!window.confirm(t('cells.removeConfirm'))) return;
                void remote.removeConnection(connectionId).then(() => controls.openOverview()).catch(error => alert(String(error)));
            },
        });
    }
    return items;
}

function safeCode(error: unknown, fallback: string): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}
