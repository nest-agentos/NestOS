import {createModuleLogger, randomUUID} from '@nestos/common';
import {resolveBrowserTarget} from '@nestos/app-contracts';
import type {KernelViewPort, SessionActivity} from '@nestos/durable-kernel/contracts';
import type {VFSNodeUI, VFSUIShell} from '@nestos/vfs-ui';
import {localSessionStatus} from './local-session-status';

const log = createModuleLogger('workbench-activity');
type ActivitySnapshot = Record<string, SessionActivity | null>;
type ReadActivity = (ids: string[]) => Promise<ActivitySnapshot | undefined>;

/** Project loaded row metadata only; never writes VFS or reloads the directory tree. */
export class LocalSessionActivityView {
    private readonly dirty = new Map<string, Set<string>>();
    private tail = Promise.resolve();
    private retryTimer?: ReturnType<typeof setTimeout>;
    private retryDelay = 1000;
    private closed = false;
    constructor(private readonly kernel: KernelViewPort, private readonly ui: () => VFSUIShell | undefined,
        private readonly visible: () => boolean, private readonly sessionPath: (id: string) => Promise<string>,
        private readonly retry?: () => void, private readonly navigationRoots?: () => readonly string[]) {}
    invalidate(sessionId: string, taskId?: string): void {
        if (this.closed) return;
        const tasks = this.dirty.get(sessionId) ?? new Set<string>(); if (taskId) tasks.add(taskId); this.dirty.set(sessionId, tasks);
    }
    private loaded() {
        const ui = this.ui();
        if (ui?.getNode && this.navigationRoots && this.visible()) return loadedActivity(ui, this.navigationRoots());
    }
    isRunning(sessionId: string): boolean {
        const row = this.loaded()?.sessions.get(sessionId)?.rows[0];
        return localSessionStatus(row?.metadata.custom.sessionActivity)?.kind === 'running';
    }
    refresh(read?: ReadActivity): Promise<void> {
        this.tail = this.tail.catch(() => {}).then(() => this.refreshNow(read)); return this.tail;
    }
    private async refreshNow(read?: ReadActivity): Promise<void> {
        if (this.closed || !this.visible()) return;
        if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = undefined;
        const pending = [...this.dirty]; this.dirty.clear();
        const snapshot = read && await this.readSnapshot(read, pending);
        // A combined navigation read can replace the tree, including its aliases.
        const loaded = pending.length ? this.loaded() : undefined;
        let retry = false;
        for (const [id, tasks] of pending) {
            if (this.closed) return;
            if (loaded && !loaded.sessions.has(id)) continue;
            const started = performance.now();
            try {await this.project(id, tasks, loaded, snapshot);}
            catch (error) {if (this.retryProjection(error, id, tasks, started)) retry = true;}
        }
        if (retry) this.scheduleRetry(); else this.retryDelay = 1000;
    }
    private async readSnapshot(read: ReadActivity, pending: [string, Set<string>][]) {
        const sessions = pending.length ? this.loaded()?.sessions : undefined;
        const ids = sessions ? pending.filter(([id]) => sessions.get(id)?.rows.length).map(([id]) => id) : [];
        try {return await read(ids);}
        catch (error) {for (const [id, tasks] of pending) this.retain(id, tasks); throw error;}
    }
    close(): void {this.closed = true; if (this.retryTimer) clearTimeout(this.retryTimer); this.dirty.clear();}
    private scheduleRetry(): void {
        if (this.closed || !this.retry || this.retryTimer) return;
        this.retryTimer = setTimeout(() => {this.retryTimer = undefined; if (!this.closed && this.visible()) this.retry?.();}, this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 15000);
    }
    private retryProjection(error: unknown, id: string, tasks: Set<string>, started: number): boolean {
        log.warn('session.activity', {operationId: randomUUID(), stage: 'project', outcome: 'error', sessionId: id,
            durationMs: Math.round(performance.now() - started), errorType: (error as {code?: string})?.code ?? 'ACTIVITY_READ_FAILED'});
        if (missingActivityResource(error)) return false;
        this.retain(id, tasks);
        return true;
    }
    private async project(id: string, tasks: Set<string>, loaded?: LoadedActivity, snapshot?: ActivitySnapshot): Promise<void> {
        const ui = this.ui(); if (!ui?.getNode || !this.kernel.sessionActivity) return;
        if (this.paused(id, tasks)) return;
        const path = loaded ? loaded.sessions.get(id)?.path : await this.sessionPath(id);
        if (!path) return;
        if (this.paused(id, tasks)) return;
        const index = loaded ?? loadedActivity(ui, [path, path + '/tasks']);
        const sessions = index.sessions.get(id)?.rows ?? [];
        if (sessions.length) {
            const activity = snapshot && Object.hasOwn(snapshot, id) ? snapshot[id] : await this.kernel.sessionActivity(id);
            if (this.paused(id, tasks)) return;
            if (activity) for (const node of sessions) updateActivity(ui, node, activity);
        }
        if (tasks.size || index.expanded.has(path + '/tasks')) await this.projectTasks(ui, index, id, path, tasks);
    }
    private async projectTasks(ui: VFSUIShell, index: LoadedActivity, id: string, path: string, tasks: Set<string>): Promise<void> {
        for (const taskId of tasks) {
            const taskNode = index.nodes.get(`${path}/tasks/${taskId}`);
            if (!taskNode) continue;
            let task;
            try {task = await this.kernel.task(id, taskId);}
            catch (error) {if (missingActivityResource(error)) continue; throw error;}
            if (this.paused(id, tasks)) return;
            ui.updateNodeMetadata(taskNode.id, {title: `${task.program.kind} · ${task.status} · ${task.id}`,
                lastModified: new Date(task.updatedAt).toISOString()});
        }
        const directory = path + '/tasks';
        if (index.expanded.has(directory) && (!tasks.size || [...tasks].some(task => !index.nodes.has(`${directory}/${task}`)))
            && ui.getSnapshot?.().expandedIds.includes(directory))
            await ui.loadDirectory(directory);
    }
    private paused(id: string, tasks: Set<string>): boolean {
        if (this.closed) return true;
        if (this.visible()) return false;
        this.retain(id, tasks);
        return true;
    }
    private retain(id: string, tasks: Set<string>): void {
        this.invalidate(id); for (const task of tasks) this.invalidate(id, task);
    }
}

function missingActivityResource(error: unknown): boolean {
    return ['ENOENT', 'SESSION_NOT_FOUND', 'TASK_NOT_FOUND'].includes(String((error as {code?: unknown})?.code));
}

interface LoadedActivity {
    expanded: Set<string>;
    nodes: Map<string, VFSNodeUI>;
    sessions: Map<string, {path: string; rows: VFSNodeUI[]}>;
}

function loadedActivity(ui: VFSUIShell, paths: readonly string[]): LoadedActivity {
    const expanded = new Set(ui.getSnapshot?.().expandedIds ?? []);
    const roots = new Set([...paths, ...expanded]);
    for (const path of [...roots])
        for (let index = path.lastIndexOf('/'); index > 0; index = path.lastIndexOf('/', index - 1)) roots.add(path.slice(0, index));
    const nodes = new Map<string, VFSNodeUI>();
    const sessions: LoadedActivity['sessions'] = new Map();
    const visit = (node?: VFSNodeUI) => {
        if (!node || nodes.has(node.id)) return;
        nodes.set(node.id, node);
        const path = String(node.metadata.custom.navigationTarget ?? node.id), target = activityTarget(path);
        if (target?.kind === 'session') {
            const session = sessions.get(target.sessionId) ?? {path, rows: []};
            session.rows.push(node);
            sessions.set(target.sessionId, session);
        }
        node.children?.forEach(visit);
    };
    for (const root of roots) visit(ui.getNode(root));
    for (const path of expanded) {
        const target = activityTarget(path);
        if (target?.kind === 'tasks' && !sessions.has(target.sessionId))
            sessions.set(target.sessionId, {path: path.slice(0, -'/tasks'.length), rows: []});
    }
    return {nodes, sessions, expanded};
}

function activityTarget(path: string) {
    try {return resolveBrowserTarget(path);} catch {return undefined;}
}

function updateActivity(ui: VFSUIShell, node: VFSNodeUI, activity: SessionActivity): void {
    const old = node.metadata.custom.sessionActivity, modified = activity.latestExit?.at;
    const lastModified = modified && modified > Date.parse(node.metadata.lastModified) ? new Date(modified).toISOString() : node.metadata.lastModified;
    if (JSON.stringify(localSessionStatus(old)) === JSON.stringify(localSessionStatus(activity)) && lastModified === node.metadata.lastModified) return;
    ui.updateNodeMetadata(node.id, {lastModified, custom: {...node.metadata.custom, sessionActivity: activity}});
}
