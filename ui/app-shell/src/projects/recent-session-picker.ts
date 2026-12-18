import {compareRecentSessions, resolveBrowserTarget, sessionMonitorLimit} from '@nestos/app-contracts';
import type {ProjectFolder, RecentProjectSession, RecentProjectSessions, SessionMonitorInterest, SessionMonitorResult} from '@nestos/app-contracts/services';
import {ACTION_ICONS, FILE_BROWSER_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import {workbenchTimestamp} from '../workbench/directory-presentation';
import {mountSessionMonitor, type MonitoredSession} from './session-monitor';
import type {SendMonitorInstruction} from './session-monitor-send';
import type {SavedMonitoredSession, SessionMonitorState} from './session-monitor-state';
import {isActiveMonitorPhase, monitorPhaseGlyph, monitorPhaseGroup, monitorPhaseLabel, monitorPhasePriority} from './session-monitor-status';

const log = createModuleLogger('recent-session-picker');

type Options = {
    visits?: import('./blackboard-visits').BlackboardVisits;
    projects: ProjectFolder[];
    activeProjectIds?: string[];
    initialProjectIds?: string[];
    initialState?: SessionMonitorState;
    onStateChange?(state: SessionMonitorState): void;
    onClose?(): void;
    signal: AbortSignal;
    readActive?(ids: string[]): Promise<RecentProjectSessions>;
    read(ids: string[]): Promise<RecentProjectSessions>;
    transcript(interests: SessionMonitorInterest[]): Promise<SessionMonitorResult[]>;
    observe(listener: (id?: string) => void): () => void;
    send?: SendMonitorInstruction;
    open(path: string): Promise<void>;
    report(error: unknown): void;
};

export interface RecentSessionPickerHandle {
    readonly open: boolean;
    focus(): void;
    close(): void;
}

function button(label: string, run: () => void, className?: string) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    if (className) element.className = className;
    element.onclick = run;
    return element;
}

function sessionIdOf(path: string): string {
    const target = resolveBrowserTarget(path);
    return target.kind === 'session' ? target.sessionId : path;
}

function toSaved(session: RecentProjectSession, names: Map<string, string>): SavedMonitoredSession {
    return {
        sessionId: sessionIdOf(session.path),
        path: session.path,
        title: session.title,
        projectId: session.projectId,
        projectName: names.get(session.projectId),
        ...(session.harnessLabel ? {harnessLabel: session.harnessLabel} : {}),
        ...(session.activityAt ? {activityAt: session.activityAt} : {}),
    };
}

function fromSaved(session: SavedMonitoredSession): RecentProjectSession {
    return {
        path: session.path,
        title: session.title,
        projectId: session.projectId ?? '',
        activityAt: session.activityAt ?? 0,
        ...(session.harnessLabel ? {harnessLabel: session.harnessLabel} : {}),
    };
}

export function showRecentSessionPicker(options: Options): RecentSessionPickerHandle | undefined {
    if (options.signal.aborted) return;
    const picker = new RecentSessionPicker(options);
    picker.show();
    return picker.handle();
}

class RecentSessionPicker {
    private readonly dialog = document.createElement('dialog');
    private readonly current = button(t('workbench.monitor.current'), () => {void this.showActive();}, 'session-monitor__tool');
    private readonly mine = button(t('workbench.monitor.mine'), () => this.showMine(), 'session-monitor__tool');
    private readonly notice = document.createElement('div');
    private readonly pickerView = document.createElement('div');
    private readonly monitorHost = document.createElement('div');
    private readonly projectsField = document.createElement('fieldset');
    private readonly projectInputs = new Map<string, HTMLInputElement>();
    private readonly projectToggle = button('', () => this.toggleAllProjects(), 'recent-session-picker__link');
    private readonly load = button(t('workbench.monitor.listRecent'), () => {void this.loadRecent();}, 'recent-session-picker__refresh');
    private readonly tools = document.createElement('div');
    private readonly search = document.createElement('input');
    private readonly monitorActiveBtn = button('', () => this.monitorActive(), 'recent-session-picker__quick-primary');
    private readonly selectQuickBtn = button('', () => this.selectQuick(), 'recent-session-picker__quick');
    private readonly clearSelBtn = button(t('workbench.monitor.clearSessions'), () => this.clearSelected(), 'recent-session-picker__link');
    private readonly results = document.createElement('div');
    private readonly status = document.createElement('p');
    private readonly monitor = button('', () => this.showMonitor(), 'recent-session-picker__start');
    private readonly chosen = new Set<string>();
    private readonly selected = new Map<string, RecentProjectSession>();
    private readonly rowCheckboxes = new Map<string, HTMLInputElement>();
    private readonly names: Map<string, string>;
    private monitored: SavedMonitoredSession[];
    private dense: boolean;
    private attentionFirst: boolean;
    private sessions: RecentProjectSession[] = [];
    private loadedOnce = false;
    private filterQuery = '';
    private stop?: () => void;
    private debounceTimer?: ReturnType<typeof setTimeout>;
    private revision = 0;

    constructor(private readonly options: Options) {
        this.names = new Map(options.projects.map(project => [project.project.id, project.displayName ?? project.name]));
        const saved = options.initialState;
        this.monitored = [...(saved?.sessions ?? [])];
        this.dense = !!saved?.dense;
        this.attentionFirst = !!saved?.attentionFirst;

        const savedProjects = (saved?.projectIds ?? []).filter(id => this.names.has(id));
        const projectSeed = savedProjects.length ? savedProjects : (options.initialProjectIds ?? []);
        for (const id of projectSeed) if (this.names.has(id)) this.chosen.add(id);
        for (const item of this.monitored) {
            if (item.projectId && this.names.has(item.projectId)) this.chosen.add(item.projectId);
            this.selected.set(item.path, fromSaved(item));
        }
    }

    handle(): RecentSessionPickerHandle {
        const dialog = this.dialog, close = this.close;
        return {
            get open() {return dialog.open;},
            focus: () => dialog.focus(),
            close,
        };
    }

    show() {
        const title = t('workbench.monitor.recentProjects');
        this.dialog.className = 'recent-session-picker';
        this.dialog.dataset.mode = 'picker';
        this.dialog.setAttribute('aria-label', title);
        this.dialog.oncancel = event => {event.preventDefault(); this.close();};

        this.pickerView.className = 'recent-session-picker__picker';
        this.monitorHost.className = 'recent-session-picker__monitor-host';
        this.monitorHost.hidden = true;

        this.pickerView.append(this.buildHeader(title), this.buildProjectPicker(), this.buildTools(), this.results, this.buildFooter());
        if (this.options.readActive) this.buildModes();
        this.dialog.append(this.pickerView, this.monitorHost);
        this.options.signal.addEventListener('abort', this.close, {once: true});
        document.body.append(this.dialog);
        this.dialog.showModal();
        this.syncProjectControls();
        this.updateSelectionControls();

        if (this.options.readActive) void this.showActive();
        else this.showMine();
    }

    private buildModes() {
        const modes = document.createElement('div');
        modes.className = 'recent-session-picker__modes';
        this.current.dataset.action = 'active-sessions';
        this.mine.dataset.action = 'my-sessions';
        this.notice.className = 'recent-session-picker__notice';
        this.notice.setAttribute('role', 'status');
        modes.append(this.current, this.mine);
        this.dialog.append(modes, this.notice);
    }

    private switchMode(active: boolean) {
        this.cancelDebounce();
        ++this.revision;
        this.stop?.();
        this.stop = undefined;
        this.current.setAttribute('aria-pressed', String(active));
        this.mine.setAttribute('aria-pressed', String(!active));
        this.current.disabled = active;
        this.mine.disabled = !active;
        this.notice.replaceChildren();
        this.monitorHost.replaceChildren();
        this.monitorHost.hidden = !active;
        this.pickerView.hidden = active;
        this.dialog.dataset.mode = active ? 'active' : 'picker';
        this.dialog.setAttribute('aria-label', t(active ? 'workbench.monitor.heading' : 'workbench.monitor.recentProjects'));
    }

    private showMine() {
        this.switchMode(false);
        this.syncProjectControls();
        if (this.monitored.length > 0) {
            this.mountMonitor(this.monitored);
        } else if (this.chosen.size) {
            void this.loadRecent();
        } else {
            this.status.textContent = t('workbench.monitor.chooseProjectHint');
        }
    }

    private async showActive() {
        const read = this.options.readActive;
        if (!read) return;
        this.switchMode(true);
        const revision = this.revision, started = performance.now(), operationId = randomUUID();
        this.monitorHost.append(this.buildHeader(t('workbench.monitor.heading')));
        this.notice.textContent = t('workbench.monitor.loadingActive');
        try {
            const selected = this.options.activeProjectIds;
            const ids = selected?.length ? selected.filter(id => this.names.has(id)) : [...this.names.keys()];
            const result = ids.length ? await read(ids) : {sessions: [], failures: []};
            if (revision !== this.revision) return;
            this.renderActive(result, new Set(ids));
            log.debug('session-monitor.overview', {operationId, stage: 'open', result: result.failures.length ? 'partial' : 'success',
                count: result.sessions.length, code: result.failures[0]?.code, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (revision !== this.revision) return;
            const raw = (error as {code?: unknown})?.code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'ACTIVE_SESSION_READ_FAILED';
            log.warn('session-monitor.overview', {operationId, stage: 'open', result: 'failure', code,
                durationMs: Math.round(performance.now() - started)});
            this.showEmpty(t('workbench.monitor.failedRead', {code}));
        }
    }

    private renderActive({sessions, failures}: RecentProjectSessions, scope: Set<string>) {
        const active = sessions.filter(item => scope.has(item.projectId)).sort(compareRecentSessions);
        const details = failures.map(({projectId, code}) => [this.names.get(projectId), code].filter(Boolean).join(' ')).join(' · ');
        const warning = details ? t('workbench.monitor.partial', {details}) : '';
        if (!active.length) {
            this.showEmpty(warning || t('workbench.monitor.noActive'));
            return;
        }
        const limit = active.length > sessionMonitorLimit ? t('workbench.monitor.activeLimit', {limit: sessionMonitorLimit}) : '';
        this.notice.textContent = [warning, limit].filter(Boolean).join(' · ');
        if (warning) this.notice.append(this.retryActive());
        const rows = active.slice(0, sessionMonitorLimit);
        this.mountMonitor(rows.map(item => toSaved(item, this.names)), rows, true);
    }

    private retryActive() {
        return button(t('workbench.monitor.retry'), () => {void this.showActive();}, 'session-monitor__tool');
    }

    private showEmpty(message: string) {
        this.notice.replaceChildren(message, this.retryActive());
        const choose = button(t('workbench.monitor.chooseRecent'), () => this.returnToPicker(), 'recent-session-picker__start');
        choose.dataset.action = 'choose-recent';
        this.monitorHost.append(choose);
    }

    private buildHeader(title: string) {
        const header = document.createElement('header');
        header.className = 'recent-session-picker__header';
        const heading = document.createElement('h2');
        heading.textContent = title;
        const close = button(ACTION_ICONS.close, this.close, 'recent-session-picker__close');
        close.title = t('action.close');
        close.setAttribute('aria-label', t('action.close'));
        header.append(heading, close);
        return header;
    }

    private buildProjectPicker() {
        this.projectsField.className = 'recent-session-picker__projects';
        const legend = document.createElement('legend');
        legend.textContent = t('workbench.monitor.chooseProjects');
        const bar = document.createElement('div');
        bar.className = 'recent-session-picker__projects-bar';
        const chips = document.createElement('div');
        chips.className = 'recent-session-picker__chips';
        for (const [id, name] of this.names) {
            const label = document.createElement('label');
            label.className = 'recent-session-picker__chip';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = this.chosen.has(id);
            input.onchange = () => this.toggleProject(id, input.checked);
            const caption = document.createElement('span');
            caption.textContent = name;
            label.append(input, caption);
            this.projectInputs.set(id, input);
            chips.append(label);
        }
        this.load.innerHTML = `${FILE_BROWSER_ICONS.refresh}<span>${t('workbench.monitor.listRecent')}</span>`;
        this.load.dataset.action = 'list-recent';
        const actions = document.createElement('div');
        actions.className = 'recent-session-picker__projects-actions';
        if (this.names.size > 1) actions.append(this.projectToggle);
        actions.append(this.load);
        bar.append(chips, actions);
        this.projectsField.append(legend, bar);
        return this.projectsField;
    }

    private buildTools() {
        this.tools.className = 'recent-session-picker__tools';
        this.tools.hidden = true;
        this.search.type = 'search';
        this.search.className = 'recent-session-picker__search';
        this.search.placeholder = t('workbench.monitor.searchSessions');
        this.search.setAttribute('aria-label', t('workbench.monitor.searchSessions'));
        this.search.oninput = () => {
            this.filterQuery = this.search.value.trim().toLowerCase();
            this.renderList();
        };
        const quick = document.createElement('div');
        quick.className = 'recent-session-picker__quick-actions';
        this.monitorActiveBtn.dataset.action = 'monitor-active';
        this.selectQuickBtn.dataset.action = 'select-quick';
        this.clearSelBtn.dataset.action = 'clear-selection';
        quick.append(this.monitorActiveBtn, this.selectQuickBtn, this.clearSelBtn);
        this.tools.append(this.search, quick);
        this.results.className = 'recent-session-picker__results';
        return this.tools;
    }

    private buildFooter() {
        const footer = document.createElement('footer');
        footer.className = 'recent-session-picker__footer';
        this.status.className = 'recent-session-picker__status';
        this.status.setAttribute('role', 'status');
        this.monitor.dataset.action = 'start-monitor';
        footer.append(this.status, this.monitor);
        return footer;
    }

    private syncProjectControls() {
        this.load.disabled = !this.chosen.size;
        const allChosen = this.names.size > 0 && this.chosen.size === this.names.size;
        this.projectToggle.textContent = t(allChosen ? 'workbench.monitor.clearProjects' : 'workbench.monitor.selectAllProjects');
    }

    private toggleAllProjects() {
        const selectAll = this.chosen.size < this.names.size;
        this.chosen.clear();
        for (const [id, input] of this.projectInputs) {
            input.checked = selectAll;
            if (selectAll) this.chosen.add(id);
        }
        this.onProjectsChanged(true);
    }

    private toggleProject(id: string, checked: boolean) {
        if (checked) this.chosen.add(id);
        else this.chosen.delete(id);
        this.onProjectsChanged(false);
    }

    private onProjectsChanged(immediate: boolean) {
        this.cancelDebounce();
        ++this.revision;
        this.syncProjectControls();
        if (!this.chosen.size) {
            this.sessions = [];
            this.selected.clear();
            this.tools.hidden = true;
            this.results.replaceChildren();
            this.status.textContent = t('workbench.monitor.chooseProjectHint');
            this.updateSelectionControls();
            return;
        }
        if (immediate) void this.loadRecent();
        else this.debounceTimer = setTimeout(() => {this.debounceTimer = undefined; void this.loadRecent();}, 280);
    }

    private cancelDebounce() {
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }
    }

    private async loadRecent() {
        this.cancelDebounce();
        if (!this.chosen.size) return;
        const revision = ++this.revision;
        this.load.disabled = true;
        this.status.textContent = t('workbench.monitor.loading');
        try {
            const value = await this.options.read([...this.chosen]);
            if (revision === this.revision) {
                this.loadedOnce = true;
                this.applyLoaded(value);
            }
        } catch (error) {
            if (revision === this.revision) {
                const code = String((error as {code?: string})?.code ?? 'RECENT_SESSIONS_READ_FAILED');
                this.status.textContent = t('workbench.monitor.failedRead', {code});
            }
        } finally {
            if (revision === this.revision) this.syncProjectControls();
        }
    }

    private applyLoaded(value: RecentProjectSessions) {
        const nextByPath = new Map(value.sessions.map(session => [session.path, session]));
        const retained: RecentProjectSession[] = [];
        for (const [path, existing] of [...this.selected.entries()]) {
            const updated = nextByPath.get(path);
            if (updated) {
                this.selected.set(path, updated);
            } else if (!existing.projectId || this.chosen.has(existing.projectId)) {
                retained.push(existing);
            } else {
                this.selected.delete(path);
            }
        }
        this.sessions = [...value.sessions, ...retained];
        this.tools.hidden = !this.sessions.length;
        this.status.textContent = value.failures.map(({projectId, code}) => `${this.names.get(projectId) ?? projectId} (${code})`).join(' · ')
            || (!this.sessions.length ? t('workbench.monitor.noRecent') : '');
        this.renderList();
        this.updateSelectionControls();
    }

    private visibleSessions(): RecentProjectSession[] {
        if (!this.filterQuery) return this.sessions;
        return this.sessions.filter(session => {
            const project = this.names.get(session.projectId) ?? '';
            return `${session.title} ${project} ${session.harnessLabel ?? ''}`.toLowerCase().includes(this.filterQuery);
        });
    }

    private renderList() {
        this.rowCheckboxes.clear();
        const visible = this.visibleSessions();
        if (!visible.length) {
            this.results.replaceChildren();
            if (this.sessions.length) {
                const empty = document.createElement('p');
                empty.className = 'recent-session-picker__empty';
                empty.textContent = t('workbench.monitor.noMatches');
                this.results.append(empty);
            }
            return;
        }
        const list = document.createElement('ol');
        list.className = 'recent-session-picker__list';
        const showProject = this.chosen.size > 1;
        list.append(...visible.map(session => this.row(session, showProject)));
        this.results.replaceChildren(list);
    }

    private row(session: RecentProjectSession, showProject: boolean) {
        const row = document.createElement('li');
        row.className = 'recent-session-picker__row';
        if (session.phase) {
            row.dataset.phase = session.phase;
            row.dataset.group = monitorPhaseGroup(session.phase);
        }
        const label = document.createElement('label');
        label.className = 'recent-session-picker__row-main';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = this.selected.has(session.path);
        input.onchange = () => this.toggleSession(session, input.checked);
        this.rowCheckboxes.set(session.path, input);

        const info = document.createElement('span');
        info.className = 'recent-session-picker__row-info';
        const titleLine = document.createElement('span');
        titleLine.className = 'recent-session-picker__row-title-line';
        const title = document.createElement('span');
        title.className = 'recent-session-picker__row-title';
        title.textContent = session.title;
        titleLine.append(title);
        if (session.phase) titleLine.append(this.phaseBadge(session.phase));

        const meta = document.createElement('span');
        meta.className = 'recent-session-picker__row-meta';
        const parts: HTMLElement[] = [];
        if (showProject && session.projectId) parts.push(this.metaTag(this.names.get(session.projectId) ?? session.projectId, 'recent-session-picker__project-tag'));
        if (session.harnessLabel) parts.push(this.metaTag(session.harnessLabel, 'recent-session-picker__source-tag'));
        if (session.activityAt) {
            const stamp = workbenchTimestamp(new Date(session.activityAt));
            const time = document.createElement('time');
            time.textContent = stamp.text;
            time.title = stamp.title;
            parts.push(time);
        }
        meta.append(...parts);
        info.append(titleLine, ...(parts.length ? [meta] : []));
        label.append(input, info);

        const open = button(t('workbench.monitor.openSession'), () => {void this.open(session.path);}, 'recent-session-picker__open');
        row.append(label, open);
        return row;
    }

    private phaseBadge(phase: NonNullable<RecentProjectSession['phase']>) {
        const badge = document.createElement('span');
        badge.className = 'session-monitor__status';
        badge.dataset.phase = phase;
        const dot = document.createElement('span');
        dot.className = 'session-monitor__status-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.textContent = monitorPhaseGlyph(phase);
        const text = document.createElement('span');
        text.className = 'session-monitor__status-label';
        text.textContent = monitorPhaseLabel(phase);
        badge.append(dot, text);
        return badge;
    }

    private metaTag(text: string, className: string) {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = text;
        return span;
    }

    private toggleSession(session: RecentProjectSession, checked: boolean) {
        if (checked) this.selected.set(session.path, session);
        else this.selected.delete(session.path);
        this.updateSelectionControls();
    }

    private activeSessions(): RecentProjectSession[] {
        return this.sessions.filter(session => isActiveMonitorPhase(session.phase))
            .sort((a, b) => monitorPhasePriority(a.phase ?? 'idle') - monitorPhasePriority(b.phase ?? 'idle') || b.activityAt - a.activityAt);
    }

    private monitorActive() {
        const active = this.activeSessions().slice(0, sessionMonitorLimit);
        if (!active.length) return;
        this.applySelection(active);
        this.showMonitor();
    }

    private selectQuick() {
        const active = this.activeSessions();
        const targets = (active.length ? active : this.visibleSessions()).slice(0, Math.min(sessionMonitorLimit, active.length || 6));
        this.applySelection(targets);
    }

    private clearSelected() {
        this.applySelection([]);
    }

    private applySelection(items: RecentProjectSession[]) {
        this.selected.clear();
        for (const item of items) this.selected.set(item.path, item);
        for (const [path, input] of this.rowCheckboxes) input.checked = this.selected.has(path);
        this.updateSelectionControls();
    }

    private updateSelectionControls() {
        const count = this.selected.size;
        const activeCount = Math.min(this.activeSessions().length, sessionMonitorLimit);
        const visibleCount = Math.min(this.visibleSessions().length, 6);

        this.monitorActiveBtn.hidden = activeCount === 0;
        this.monitorActiveBtn.textContent = t('workbench.monitor.monitorActive', {count: activeCount});
        this.selectQuickBtn.hidden = !this.sessions.length;
        this.selectQuickBtn.textContent = activeCount > 0
            ? t('workbench.monitor.selectActive', {count: activeCount})
            : t('workbench.monitor.selectTop', {count: visibleCount});
        this.clearSelBtn.hidden = count === 0;

        this.monitor.disabled = count < 1 || count > sessionMonitorLimit;
        this.monitor.textContent = count > sessionMonitorLimit
            ? t('workbench.monitor.startMonitorLimit', {limit: sessionMonitorLimit, count})
            : count > 0
                ? t('workbench.monitor.startMonitor', {count})
                : t('workbench.monitor.showSelected', {limit: sessionMonitorLimit});
    }

    private emitState() {
        this.options.onStateChange?.({
            projectIds: [...this.chosen],
            sessions: [...this.monitored],
            dense: this.dense,
            attentionFirst: this.attentionFirst,
        });
    }

    private showMonitor() {
        const ordered = [...this.selected.values()]
            .sort((a, b) => monitorPhasePriority(a.phase ?? 'idle') - monitorPhasePriority(b.phase ?? 'idle')
                || b.activityAt - a.activityAt || a.path.localeCompare(b.path));
        this.monitored = ordered.map(session => toSaved(session, this.names));
        this.emitState();
        this.mountMonitor(this.monitored, ordered);
    }

    private mountMonitor(saved: SavedMonitoredSession[], live?: RecentProjectSession[], active = false) {
        this.stop?.();
        const byPath = new Map((live ?? []).map(item => [item.path, item]));
        const sessions = saved.map(item => ({...item, ...byPath.get(item.path),
            projectName: (item.projectId && this.names.get(item.projectId)) ?? item.projectName}));
        this.pickerView.hidden = true;
        this.monitorHost.hidden = false;
        this.dialog.dataset.mode = 'monitor';
        this.dialog.setAttribute('aria-label', t('workbench.monitor.heading'));
        const anchor = document.createElement('div');
        this.monitorHost.replaceChildren(anchor);
        this.stop = mountSessionMonitor(anchor, sessions, this.options.transcript,
            path => this.open(path), () => this.dialog.open && this.dialog.dataset.mode === 'monitor',
            this.options.observe, {
                onBack: () => this.returnToPicker(),
                onClose: this.close,
                send: this.options.send,
                initialDense: this.dense,
                recentOverview: active, visits:this.options.visits,
                initialAttentionFirst: active || this.attentionFirst,
                onSessionsChange: active ? undefined : remaining => this.handleSessionsChanged(remaining),
                onPreferencesChange: prefs => {
                    this.dense = prefs.dense;
                    if (!active) this.attentionFirst = prefs.attentionFirst;
                    this.emitState();
                },
            });
    }

    private handleSessionsChanged(remaining: MonitoredSession[]) {
        this.monitored = remaining.map(item => ({
            sessionId: item.sessionId,
            path: item.path,
            title: item.title,
            ...(item.projectId ? {projectId: item.projectId} : {}),
            ...(item.projectName ? {projectName: item.projectName} : {}),
            ...(item.harnessLabel ? {harnessLabel: item.harnessLabel} : {}),
            ...(item.activityAt ? {activityAt: item.activityAt} : {}),
        }));
        const keepPaths = new Set(this.monitored.map(item => item.path));
        for (const path of [...this.selected.keys()]) {
            if (!keepPaths.has(path)) this.selected.delete(path);
        }
        this.emitState();
    }

    private returnToPicker() {
        this.switchMode(false);
        this.syncProjectControls();
        this.selected.clear();
        for (const item of this.monitored) this.selected.set(item.path, fromSaved(item));
        for (const [path, input] of this.rowCheckboxes) input.checked = this.selected.has(path);
        this.updateSelectionControls();
        if (!this.loadedOnce && this.chosen.size > 0) void this.loadRecent();
        else if (!this.chosen.size) this.status.textContent = t('workbench.monitor.chooseProjectHint');
        (this.monitor.disabled ? this.load : this.monitor).focus();
    }

    private async open(path: string) {
        this.close();
        try {await this.options.open(path);} catch (error) {this.options.report(error);}
    }

    private readonly close = () => {
        this.cancelDebounce();
        ++this.revision;
        this.stop?.();
        this.stop = undefined;
        this.options.signal.removeEventListener('abort', this.close);
        this.dialog.close();
        this.dialog.remove();
        this.options.onClose?.();
    };
}
