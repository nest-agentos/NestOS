import {harnessSessionDisplayTitle} from '@nestos/common';
import {conversationStatus} from '@nestos/llm-ui-adapter/presentation';
import { harnessObservation as observeHarness } from '@nestos/app-contracts';

import { resolveBrowserTarget } from '@nestos/app-contracts';
import type { ProjectService } from '@nestos/app-contracts/services';
import type { VFSNodeUI } from '@nestos/vfs-ui';
import {localSessionStatus} from './local-session-status';
import {nestedSessionTitle} from './session-grouping';
import {filterSessionRows, localFilterStatus, remoteFilterStatus, type SessionStatusFilter, type SessionStatuses} from './session-status-filter';

/** Host presentation over public tree ports; no access to the library's internal DOM. */
export class RemoteSessionStatusView {
    private readonly stops = new Map<string, () => void>();
    private readonly tabs = new Map<string, string>();
    private current?: string;
    private readonly loadedProjects = new Set<string>();
    private visible = true;
    private navigationVisible = true;
    private activeTab?: string;
    private readonly deadlines = new Map<string, number>();
    private refreshTimer?: ReturnType<typeof setTimeout>;
    private observed = '';
    private revision = 0;
    constructor(private readonly harnessObservation: typeof observeHarness, private readonly projects: ProjectService | undefined, private readonly changed: () => void,
        private readonly tabStatus: (id: string, icon: string, tooltip: string) => void,
        private readonly tabTitle?: (id: string, title: string) => void,
        private readonly connections?: import('@nestos/app-contracts/services').ConnectionObservation,
        private readonly waitingInput?: (id: string) => string | undefined) {}
    project(id?: string) { this.current = id; this.sync(); }
    attach(tab: string, project: string) { this.tabs.set(tab, project); this.activeTab = tab; this.sync(); }
    activate(tab?: string) { this.activeTab = tab; this.sync(); }
    setNavigationVisible(visible: boolean) {
        this.navigationVisible = visible;
        if (!visible) for (const key of this.deadlines.keys()) if (key !== 'tab:' + this.activeTab) this.deadlines.delete(key);
        this.sync(); this.scheduleRefresh();
    }
    detach(tab: string) { this.tabs.delete(tab); this.deadlines.delete('tab:' + tab); this.sync(); this.scheduleRefresh(); }
    setVisible(visible: boolean) { this.visible = visible; this.sync(); this.scheduleRefresh(); }
    async refresh(): Promise<void> {
        const status = this.projects?.remoteMounts?.sessionStatus;
        if (status) await Promise.all([...this.stops.keys()].map(id => status.refresh(id)));
    }
    private sync() {
        const candidates = this.navigationVisible ? [this.current, ...this.loadedProjects, ...this.tabs.values()]
            : [this.activeTab && this.tabs.get(this.activeTab)];
        const current = this.activeTab && this.tabs.get(this.activeTab) || this.current;
        const interested = this.visible && current ? [current] : [];
        const key = JSON.stringify(interested);
        if (key !== this.observed) {
            this.observed = key;
            void this.connections?.update(interested, ++this.revision).catch(error => console.error('[connections]', error));
        }
        const status = this.projects?.remoteMounts?.sessionStatus;
        if (!status) return;
        const ids = new Set(this.visible ? candidates.filter((id): id is string => !!id
            && !!this.projects?.remoteMounts?.list(id).some(m => m.at === '/' && m.serverProjectId)) : []);
        for (const [tab, project] of this.tabs) if (!ids.has(project)) this.tabStatus(tab, '', '');
        for (const [id, stop] of this.stops) if (!ids.has(id)) { stop(); this.stops.delete(id); }
        for (const id of ids) if (!this.stops.has(id)) this.stops.set(id, status.subscribe(id, () => {
            this.refreshTabs();
            this.changed();
        }));
    }
    private refreshTabs() {
        const status = this.projects?.remoteMounts?.sessionStatus;
        for (const [tab, project] of this.tabs) {
            if (!this.navigationVisible && tab !== this.activeTab) continue;
            let target;
            try { target = resolveBrowserTarget(tab); } catch { continue; }
            if (target.kind !== 'remote' || !target.profileId || !target.nativeSessionId) continue;
            const observation = status?.get(project, target.profileId, target.nativeSessionId);
            const row = status?.record(project, target.profileId, target.nativeSessionId);
            if (row?.title) this.tabTitle?.(tab, row.title);
            const view = observation && conversationStatus(observation);
            this.tabStatus(tab, view?.icon ?? '', view?.tooltip ?? '');
            this.deadline('tab:' + tab, view?.refreshAt);
        }
        this.scheduleRefresh();
    }
    private deadline(id: string, time?: number) {
        if (time === undefined) this.deadlines.delete(id); else this.deadlines.set(id, time);
    }
    private scheduleRefresh() {
        clearTimeout(this.refreshTimer); this.refreshTimer = undefined;
        if (!this.visible || !this.deadlines.size) return;
        const next = Math.min(...this.deadlines.values());
        this.refreshTimer = setTimeout(() => {
            for (const [id, time] of this.deadlines) if (time <= Date.now()) this.deadlines.delete(id);
            this.refreshTabs(); this.changed(); this.scheduleRefresh();
        }, Math.max(0, next - Date.now()));
    }
    items(items: VFSNodeUI[], filter?: SessionStatusFilter): VFSNodeUI[] {
        this.loadedProjects.clear();
        for (const id of this.deadlines.keys()) if (id.startsWith('tree:')) this.deadlines.delete(id);
        const statuses: SessionStatuses | undefined = filter ? new Map() : undefined;
        const projected = this.projectItems(items, statuses, this.current);
        this.sync(); this.scheduleRefresh();
        return statuses && filter ? filterSessionRows(projected, statuses, filter) : projected;
    }
    private projectItems(items: VFSNodeUI[], statuses?: SessionStatuses, inherited?: string, parentTitle = ''): VFSNodeUI[] {
        return items.map(item => {
            const projectId = typeof item.metadata.custom.projectId === 'string' ? item.metadata.custom.projectId : inherited;
            let target;
            try { target = resolveBrowserTarget(item.id); } catch { return item; }
            let presentation = item.presentation;
            const local = localSessionStatus(item.metadata.custom.sessionActivity);
            if (target.kind === 'session' || local) {
                statuses?.set(item.id, localFilterStatus(item.metadata.custom.sessionActivity));
                const kind = local?.kind === 'completed' && !presentation?.unread ? undefined : local?.kind;
                const tooltip = [local?.text, presentation?.subtitle].filter(Boolean).join('\n');
                const waiting = target.kind === 'session' && this.waitingInput?.(target.sessionId);
                presentation = {...presentation, ...(waiting && {attention: waiting}), subtitle: undefined, rowStatus: {kind, tooltip}};
            }
            if (target.kind === 'remote' && target.profileId && target.nativeSessionId) {
                const state = this.treeObservation(item, projectId, target.profileId, target.nativeSessionId);
                statuses?.set(item.id, remoteFilterStatus(state));
                const view = conversationStatus(state);
                const kind = view.indicator === 'waiting' ? 'blocked' : view.indicator === 'running' ? 'running'
                    : state.nativeError || state.lastResult === 'failed' ? 'failed'
                    : state.lastResult === 'completed' && presentation?.unread ? 'completed' : undefined;
                presentation = {...presentation, subtitle: undefined, rowStatus: {kind, tooltip: view.tooltip}};
                this.deadline('tree:' + projectId + ':' + item.id, view.refreshAt);
            }
            const record = target.kind === 'remote' && target.profileId && target.nativeSessionId && projectId
                ? this.projects?.remoteMounts?.sessionStatus?.record(projectId, target.profileId, target.nativeSessionId) : undefined;
            const subagent = item.metadata.custom.remoteSubagent as Parameters<typeof harnessSessionDisplayTitle>[0]['subagent'];
            const displayTitle = record?.title && harnessSessionDisplayTitle({title: record.title, subagent});
            const title = !displayTitle ? item.metadata.title : item.metadata.custom.groupedUnderParent === true
                ? nestedSessionTitle(item.metadata.custom, displayTitle, parentTitle) : displayTitle;
            return {...item, metadata: title !== item.metadata.title ? {...item.metadata, title} : item.metadata, presentation,
                children: item.children && this.projectItems(item.children, statuses, projectId, displayTitle || item.metadata.title)};
        });
    }
    private treeObservation(item: VFSNodeUI, projectId: string | undefined, profileId: string, sessionId: string) {
        if (projectId && this.loadedProjects.size < 16) this.loadedProjects.add(projectId);
        const observation = projectId && this.projects?.remoteMounts?.sessionStatus?.get(projectId, profileId, sessionId);
        const raw = item.metadata.custom;
        const observedAt = Number(raw.remoteObservedAt) || 0;
        return observation || this.harnessObservation({id: sessionId, title: '', cwd: null,
            status: typeof raw.remoteStatus === 'string' ? raw.remoteStatus : null,
            updatedAt: Date.parse(item.metadata.lastModified) || null, resumable: false,
            statusDetails: raw.remoteStatusDetails as never, lastTurnResult: raw.remoteLastResult as never}, [],
        {source: 'list', observedAt, stale: Date.now() - observedAt > 30_000});
    }
    async destroy(): Promise<void> {
        this.visible = false; clearTimeout(this.refreshTimer); this.deadlines.clear();
        for (const stop of this.stops.values()) stop();
        this.stops.clear(); this.tabs.clear(); this.loadedProjects.clear();
        await this.connections?.dispose();
    }
}
