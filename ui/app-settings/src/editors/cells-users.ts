import {createModuleLogger, escapeHTML, randomUUID, t} from '@nestos/common';
import {projectIdBase} from '@nestos/app-contracts';
import type {RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import type {
    CellsIdentityManagement,
    CellsIdentityNode,
    CellsIdentityOverview,
    CellsProjectAssignment,
    CellsProjectChange,
} from '@nestos/app-contracts/user-permissions';

const log = createModuleLogger('toolbox-cells-users');

export type CellsUsersPort = Pick<CellsIdentityManagement, 'overview' | 'managedProjects' | 'listAssignments' | 'changeProject' | 'listProjects'>;

interface ResolvedNodeUsers {
    mode?: CellsIdentityNode['mode'];
    serverId?: string;
    users: Array<{userId: string; principalId: string; connectionName?: string}>;
}

/** Displays users bound to a Cell node and manages their assigned projects on that node. */
export class CellsNodeUsersPanel {
    private readonly section = document.createElement('section');
    private readonly summaryEl = document.createElement('div');
    private readonly assignBox = document.createElement('div');
    private readonly userTabs = document.createElement('div');
    private readonly addForm = document.createElement('form');
    private selectedUser = '';
    private readonly statusEl = document.createElement('p');
    private readonly resultEl = document.createElement('p');
    private readonly listEl = document.createElement('ul');
    private readAbort?: AbortController;
    private node?: RemoteFileSystemConfig;
    private resolved: ResolvedNodeUsers = {users: []};
    private busy = false;
    private closed = false;

    constructor(container: HTMLElement, private readonly port?: CellsUsersPort, title = t('cells.users')) {
        this.section.className = 'cells-node__section cells-node__users';
        this.section.dataset.cellsUsers = '';
        const heading = document.createElement('h3');
        heading.textContent = title;
        this.statusEl.className = 'cells-node__hint';
        this.statusEl.setAttribute('role', 'status');
        this.resultEl.className = 'cells-node__feedback';
        this.resultEl.setAttribute('role', 'status');
        this.listEl.className = 'cells-node__user-projects';
        this.buildAssignmentControls();
        this.section.append(heading, this.summaryEl, this.assignBox);
        container.append(this.section);
    }

    async load(node: RemoteFileSystemConfig | undefined, group?: RemoteFileSystemConfig[]): Promise<void> {
        this.readAbort?.abort();
        this.node = node;
        this.resultEl.textContent = '';
        if (!node) { this.section.hidden = true; return; }
        if (!this.port) { this.renderStandalone(node); return; }
        this.section.hidden = false;
        const controller = this.readAbort = new AbortController(), {signal} = controller;
        this.statusEl.textContent = t('cells.loading');
        try {
            const overview = await traced('overview', () => this.port!.overview(signal));
            if (signal.aborted || this.closed) return;
            this.resolved = group && node.serverId ? resolveGroup(node.serverId, group, overview) : resolveUsersForNode(node, overview);
            this.renderIdentitySummary(node);
            await this.loadSelectedUserProjects(signal);
        } catch (error) {
            if (!signal.aborted && !this.closed) this.statusEl.textContent = failureMessage(error);
        }
    }

    destroy(): void {
        this.closed = true;
        this.readAbort?.abort();
        this.section.remove();
    }

    private buildAssignmentControls(): void {
        this.assignBox.className = 'cells-node__assignments';
        this.assignBox.hidden = true;
        const toolbar = document.createElement('div');
        toolbar.className = 'cells-node__assignments-bar';
        this.userTabs.className = 'cells-node__user-tabs';
        this.userTabs.setAttribute('role', 'group');
        this.userTabs.setAttribute('aria-label', t('userPermissions.user'));
        this.userTabs.dataset.cellsUserSelect = '';
        this.addForm.className = 'cells-node__add-project';
        toolbar.append(this.userTabs);
        this.assignBox.append(toolbar, this.resultEl, this.statusEl, this.listEl, this.addForm);
    }

    private selectUser(userId: string): void {
        this.selectedUser = userId;
        this.resultEl.textContent = '';
        this.markSelectedUser();
        this.readAbort?.abort();
        const controller = this.readAbort = new AbortController();
        void this.loadSelectedUserProjects(controller.signal);
    }

    private markSelectedUser(): void {
        for (const tab of this.userTabs.querySelectorAll<HTMLButtonElement>('button')) {
            tab.setAttribute('aria-pressed', String(tab.dataset.userId === this.selectedUser));
        }
    }

    private renderStandalone(node: RemoteFileSystemConfig): void {
        const principal = node.authorization?.principalId ?? node.username;
        this.assignBox.hidden = true;
        if (!principal) { this.section.hidden = true; return; }
        this.section.hidden = false;
        this.summaryEl.innerHTML = `<p class="cells-node__hint">${escapeHTML(t('cells.principalSummary', {principal}))}</p>`;
    }

    private renderIdentitySummary(node: RemoteFileSystemConfig): void {
        const {users, mode} = this.resolved;
        const principal = node.authorization?.principalId ?? node.username;
        if (!users.length) {
            const text = principal ? `${t('cells.principalSummary', {principal})} · ${t('cells.noUsers')}` : t('cells.noUsers');
            this.summaryEl.innerHTML = `<p class="cells-node__hint">${escapeHTML(text)}</p>`;
            this.assignBox.hidden = true;
            return;
        }
        const modeText = mode ? t(`userPermissions.${mode}`) : '';
        const badges = users.map(u => `<span class="cells-node__user-pill" data-cells-bound-user="${escapeHTML(u.userId)}"><strong>${escapeHTML(u.userId)}</strong>${u.principalId !== u.userId ? ` → ${escapeHTML(u.principalId)}` : ''}${u.connectionName ? ' · ' + escapeHTML(u.connectionName) : ''}</span>`).join(' ');
        this.summaryEl.innerHTML = `<div class="cells-node__user-list">${modeText ? `<span class="cells-node__hint">${escapeHTML(modeText)}:</span> ` : ''}${badges}</div>`;
        this.syncUserSelector();
    }

    private syncUserSelector(): void {
        const canManage = Boolean(this.resolved.serverId && (this.port?.managedProjects || (this.port?.listAssignments && this.port?.changeProject)));
        const users = this.resolved.users;
        this.assignBox.hidden = !canManage || !users.length;
        if (this.assignBox.hidden) return;
        if (!users.some(u => u.userId === this.selectedUser)) this.selectedUser = users[0]!.userId;
        this.userTabs.replaceChildren(...users.map(u => {
            const tab = document.createElement('button');
            tab.type = 'button'; tab.className = 'cells-node__user-tab'; tab.dataset.userId = u.userId;
            tab.textContent = u.userId;
            tab.onclick = () => this.selectUser(u.userId);
            return tab;
        }));
        this.markSelectedUser();
    }

    private async loadSelectedUserProjects(signal: AbortSignal): Promise<void> {
        const serverId = this.resolved.serverId, userId = this.selectedUser;
        this.listEl.replaceChildren();
        this.addForm.replaceChildren();
        if (this.assignBox.hidden || !serverId || !userId) { this.statusEl.textContent = ''; return; }
        this.statusEl.textContent = t('userPermissions.loadingProjects');
        try {
            const projects = await traced('projects', () => this.readProjects(userId, serverId, signal));
            if (signal.aborted || this.closed) return;
            this.statusEl.textContent = projects.length ? '' : t('cells.userProjectsEmpty');
            this.listEl.replaceChildren(...projects.map(project => this.createProjectRow(userId, serverId, project)));
            await this.renderAddProject(userId, serverId, projects, signal);
        } catch (error) {
            if (!signal.aborted && !this.closed) this.statusEl.textContent = failureMessage(error);
        }
    }

    private readProjects(userId: string, serverId: string, signal: AbortSignal): Promise<CellsProjectAssignment[]> {
        if (this.port?.managedProjects) {
            return this.port.managedProjects.projects({userId, serverId, serverName: this.node?.name ?? serverId}, signal);
        }
        return this.port!.listAssignments!(userId, serverId, signal);
    }

    private writeProject(command: CellsProjectChange) {
        if (this.port?.managedProjects) return this.port.managedProjects.change(command);
        return this.port!.changeProject!(command);
    }

    private createProjectRow(userId: string, serverId: string, project: CellsProjectAssignment): HTMLLIElement {
        const row = document.createElement('li'), name = document.createElement('strong');
        row.append(document.createTextNode(t('userPermissions.registeredProject')));
        name.textContent = project.name;
        if (project.name !== project.id) name.title = project.id;
        const form = document.createElement('form');
        const access = document.createElement('select');
        access.setAttribute('aria-label', `${project.name} · ${t('userPermissions.access')}`);
        access.append(new Option(t('userPermissions.readOnly'), 'ro'), new Option(t('userPermissions.readWrite'), 'rw'));
        access.value = project.access;
        const save = document.createElement('button'), revoke = document.createElement('button');
        save.type = 'submit'; save.className = 'settings-btn settings-btn--secondary'; save.textContent = t('action.save'); save.disabled = true;
        revoke.type = 'button'; revoke.className = 'settings-btn settings-btn--secondary'; revoke.textContent = t('userPermissions.revokeProject');
        access.onchange = () => { save.disabled = access.value === project.access; };
        form.onsubmit = event => {
            event.preventDefault();
            if (!save.disabled) void this.applyChange({userId, projectId: project.id, serverId,
                serverProjectId: project.serverProjectId, access: access.value === 'rw' ? 'rw' : 'ro'});
        };
        revoke.onclick = () => {
            if (window.confirm(t('userPermissions.confirmRevokeProject', {userId, projectId: project.name})))
                void this.applyChange({userId, projectId: project.id, access: 'none'});
        };
        form.append(access, save, revoke);
        row.append(name, form);
        return row;
    }

    private async renderAddProject(userId: string, serverId: string, assigned: CellsProjectAssignment[], signal: AbortSignal): Promise<void> {
        if (!this.port?.listProjects) return;
        const choices = await traced('projects', () => this.port!.listProjects!(userId, serverId, signal));
        if (signal.aborted || this.closed) return;
        const taken = new Set(assigned.map(project => project.serverProjectId));
        const free = choices.filter(choice => !taken.has(choice.id));
        if (!free.length) { this.addForm.replaceChildren(); return; }
        const project = document.createElement('select'), access = document.createElement('select');
        project.setAttribute('aria-label', t('cellsManagement.chooseProject'));
        project.append(...free.map(choice => new Option(choice.name, choice.id)));
        access.setAttribute('aria-label', t('userPermissions.access'));
        const sync = () => {
            const max = free.find(choice => choice.id === project.value)?.access ?? 'ro';
            access.replaceChildren(new Option(t('userPermissions.readOnly'), 'ro'), ...(max === 'rw' ? [new Option(t('userPermissions.readWrite'), 'rw')] : []));
        };
        project.onchange = sync; sync();
        const submit = document.createElement('button');
        submit.type = 'submit'; submit.className = 'settings-btn'; submit.textContent = t('cellsManagement.addProject');
        this.addForm.onsubmit = event => {
            event.preventDefault();
            const choice = free.find(item => item.id === project.value);
            if (choice) void this.applyChange({userId, projectId: projectIdBase(choice.name, serverId), serverId,
                serverProjectId: choice.id, access: access.value === 'rw' ? 'rw' : 'ro'});
        };
        this.addForm.replaceChildren(project, access, submit);
    }

    private async applyChange(command: CellsProjectChange): Promise<void> {
        if (this.busy || this.closed) return;
        this.busy = this.userTabs.inert = this.listEl.inert = this.addForm.inert = true;
        this.resultEl.textContent = t('userPermissions.savingProject');
        this.resultEl.dataset.error = 'false';
        try {
            const receipt = await traced('change', () => this.writeProject(command));
            this.resultEl.textContent = t(receipt.access === 'none' ? 'userPermissions.projectRevoked' : 'userPermissions.projectAssigned',
                {userId: receipt.userId, projectId: receipt.name ?? receipt.projectId});
        } catch (error) {
            this.resultEl.dataset.error = 'true';
            this.resultEl.textContent = failureMessage(error);
        } finally {
            this.busy = this.userTabs.inert = this.listEl.inert = this.addForm.inert = false;
            if (!this.closed) {
                const controller = this.readAbort = new AbortController();
                await this.loadSelectedUserProjects(controller.signal);
            }
        }
    }
}

function resolveGroup(serverId: string, connections: RemoteFileSystemConfig[], overview: CellsIdentityOverview): ResolvedNodeUsers {
    const server = overview.nodes.find(node => node.serverId === serverId);
    const users = (server?.users ?? []).map(({userId, principalId, connectionId}) => ({
        userId, principalId,
        connectionName: connections.length > 1 ? connections.find(c => c.id === connectionId)?.name : undefined,
    }));
    return {serverId, mode:server?.mode, users};
}

export function resolveUsersForNode(node: Pick<RemoteFileSystemConfig, 'id' | 'serverId'>, overview?: CellsIdentityOverview): ResolvedNodeUsers {
    if (!overview) return {users: []};
    for (const entry of overview.nodes) {
        const direct = entry.users.filter(u => u.connectionId === node.id);
        if (direct.length) return {mode: entry.mode, serverId: entry.serverId, users: direct.map(u => ({userId: u.userId, principalId: u.principalId}))};
    }
    if (node.serverId) {
        const byServer = overview.nodes.find(entry => entry.serverId === node.serverId);
        if (byServer) return {mode: byServer.mode, serverId: byServer.serverId, users: byServer.users.filter(u => !u.connectionId).map(u => ({userId: u.userId, principalId: u.principalId}))};
    }
    return {serverId: node.serverId, users: []};
}

function errorCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CELLS_USERS_REQUEST_FAILED';
}

function failureMessage(error: unknown): string {
    return `${error instanceof Error && error.message ? error.message : t('userPermissions.failed')} (${errorCode(error)})`;
}

async function traced<T>(stage: 'overview' | 'projects' | 'change', action: () => Promise<T>): Promise<T> {
    const operation = 'toolbox.cells.assignments', operationId = randomUUID(), start = performance.now();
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
