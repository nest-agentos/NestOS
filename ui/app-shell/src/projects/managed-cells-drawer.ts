import {createModuleLogger, FILE_BROWSER_ICONS, randomUUID, t} from '@nestos/common';
import type {CellsProjectAssignment, CellsProjectChange, ManagedCellsScope, ManagedCellsSidebarPort} from '@nestos/app-contracts/user-permissions';
import {decorateButton} from '../workbench/controls';

const log = createModuleLogger('workbench-managed-cells');
const scopeKey = (scope: ManagedCellsScope) => JSON.stringify([scope.userId, scope.serverId]);

/** The sidebar consumes assignment metadata and commands only. */
export class ManagedCellsDrawer {
    readonly element = document.createElement('div');
    private readonly scope = document.createElement('select');
    private readonly refresh = document.createElement('button');
    private readonly list = document.createElement('ul');
    private readonly status = document.createElement('div');
    private readonly result = document.createElement('div');
    private scopes: ManagedCellsScope[] = [];
    private read?: AbortController;
    private active = false;
    private busy = false;
    private closed = false;

    constructor(private readonly service: ManagedCellsSidebarPort) {
        this.element.className = 'workbench-managed-cells';
        const toolbar = document.createElement('div');
        toolbar.className = 'workbench-managed-cells__toolbar';
        this.scope.setAttribute('aria-label', t('workbench.managedCells.scope'));
        this.scope.disabled = true;
        this.scope.onchange = () => {this.result.textContent = ''; void this.load(false);};
        this.refresh.type = 'button';
        decorateButton(this.refresh, FILE_BROWSER_ICONS.refresh, t('action.refresh'), true);
        this.refresh.onclick = () => {this.result.textContent = ''; void this.load(true);};
        this.status.setAttribute('role', 'status');
        this.result.setAttribute('role', 'status');
        toolbar.append(this.scope, this.refresh);
        this.element.append(toolbar, this.result, this.status, this.list);
    }

    setActive(active: boolean): void {
        if (active === this.active || this.closed) return;
        this.active = active;
        if (active) void this.load(true);
        else this.read?.abort();
    }

    private async load(reloadScopes: boolean): Promise<void> {
        if (!this.active || this.busy || this.closed) return;
        this.read?.abort();
        const read = this.read = new AbortController(), {signal} = read;
        this.list.replaceChildren();
        if (reloadScopes) this.scope.disabled = true;
        this.status.textContent = t('userPermissions.loadingProjects');
        try {
            if (reloadScopes) this.updateScopes(await traced('scopes', () => this.service.scopes(signal)), signal);
            if (signal.aborted) return;
            const scope = this.scopes.find(item => scopeKey(item) === this.scope.value);
            const projects = scope && await traced('projects', () => this.service.projects(scope, signal));
            if (signal.aborted) return;
            this.status.textContent = this.listMessage(projects);
            if (scope && projects) this.list.replaceChildren(...projects.map(project => this.row(scope, project)));
        } catch (error) {
            if (!signal.aborted) this.status.textContent = failureMessage(error);
        } finally {
            if (this.read === read) this.read = undefined;
        }
    }

    private updateScopes(scopes: ManagedCellsScope[], signal: AbortSignal): void {
        if (signal.aborted) return;
        const selected = this.scope.value;
        this.scopes = scopes;
        this.scope.replaceChildren(new Option(t('workbench.managedCells.chooseScope'), ''), ...scopes.map(scope =>
            new Option(`${scope.userId} · ${scope.serverName}`, scopeKey(scope))));
        this.scope.value = scopes.some(scope => scopeKey(scope) === selected) ? selected : scopes.length === 1 ? scopeKey(scopes[0]!) : '';
        this.scope.disabled = scopes.length === 0;
    }

    private listMessage(projects?: readonly CellsProjectAssignment[]): string {
        if (projects?.length) return '';
        if (projects) return t('workbench.managedCells.empty');
        return this.scopes.length ? '' : t('workbench.managedCells.noScopes');
    }

    private row(scope: ManagedCellsScope, project: CellsProjectAssignment): HTMLLIElement {
        const row = document.createElement('li'), name = document.createElement('strong');
        name.textContent = project.name;
        if (project.name !== project.id) name.title = project.id;
        const form = document.createElement('form');
        const access = document.createElement('select');
        access.setAttribute('aria-label', `${project.name} · ${t('userPermissions.access')}`);
        access.append(new Option(t('userPermissions.readOnly'), 'ro'), new Option(t('userPermissions.readWrite'), 'rw'));
        access.value = project.access;
        const save = document.createElement('button'), revoke = document.createElement('button');
        save.type = 'submit'; save.textContent = t('action.save'); save.disabled = true;
        revoke.type = 'button'; revoke.textContent = t('userPermissions.revokeProject');
        access.onchange = () => {save.disabled = access.value === project.access;};
        const target = {userId: scope.userId, projectId: project.id};
        form.onsubmit = event => {
            event.preventDefault();
            if (!save.disabled) void this.change({...target, serverId: scope.serverId, serverProjectId: project.serverProjectId,
                access: access.value === 'rw' ? 'rw' : 'ro'});
        };
        revoke.onclick = () => {
            if (window.confirm(t('userPermissions.confirmRevokeProject', {...target, projectId: project.name})))
                void this.change({...target, access: 'none'});
        };
        form.append(access, save, revoke);
        row.append(name, form);
        return row;
    }

    private async change(command: CellsProjectChange): Promise<void> {
        if (this.busy || this.closed || !this.active) return;
        this.busy = this.scope.disabled = this.refresh.disabled = this.list.inert = true;
        this.result.textContent = t('userPermissions.savingProject');
        try {
            const receipt = await traced('change', () => this.service.change(command));
            this.result.textContent = t(receipt.access === 'none' ? 'userPermissions.projectRevoked' : 'userPermissions.projectAssigned',
                {userId: receipt.userId, projectId: receipt.name ?? receipt.projectId});
        } catch (error) {
            this.result.textContent = failureMessage(error);
        } finally {
            this.busy = this.refresh.disabled = this.list.inert = false;
            if (!this.closed) await this.load(true);
        }
    }

    destroy(): void {this.closed = true; this.read?.abort(); this.element.remove();}
}

function errorCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CELLS_SIDEBAR_REQUEST_FAILED';
}

function failureMessage(error: unknown): string {
    return `${error instanceof Error && error.message ? error.message : t('userPermissions.failed')} (${errorCode(error)})`;
}

async function traced<T>(stage: 'scopes' | 'projects' | 'change', action: () => Promise<T>): Promise<T> {
    const operation = 'workbench.cells.assignments', operationId = randomUUID(), start = performance.now();
    const fields = () => ({operation, operationId, stage, durationMs: Math.round(performance.now() - start)});
    try {
        const result = await action();
        log.info(operation, {...fields(), result: 'success'});
        return result;
    } catch (error) {
        if ((error as {name?: string})?.name === 'AbortError') log.debug(operation, {...fields(), result: 'cancelled'});
        else {
            const requestId = (error as {requestId?: unknown})?.requestId;
            log.warn(operation, {...fields(), result: 'failure', code: errorCode(error),
                ...(typeof requestId === 'string' && /^[\w-]{1,80}$/.test(requestId) && {requestId})});
        }
        throw error;
    }
}
