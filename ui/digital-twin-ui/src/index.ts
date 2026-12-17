import {createInputSurface, type InputSurface, voiceOptions} from '@nestos/ui-common-adapter';
import {readCollectionExecutor} from './collection-fields';
import type {ScannerTarget, SourceConnections, TwinWorkbenchHost} from './host';
import {scannerFieldChange, updateExecutorMode, updateInputMode, readScannerExecutor, readScannerFile} from './scanner-fields';
import { memoryInput } from './memory-input';
import { loadOverview } from './load-overview';
import { graphView } from './graph-view';
import { escapeHTML, escapeAttr, t } from '@nestos/common';
import {ContentReloadGuard, formBaseline, hasFormChanges} from '@nestos/ui-common';
import {TWIN_KINDS} from '@nestos/app-contracts';
import type { TwinSourceSpec } from '@nestos/app-contracts';
import type { DigitalTwinService, TwinScanRuleInput, TwinViewRequest, TwinViewSnapshot } from '@nestos/app-contracts/services';
import { TWIN_PAGES, button, label, overview, memories, type TwinSnapshot, type TwinPage } from './view';
import { scanPage, scanRunPage, scheduledTasksPage, type TwinSourcesTab } from './scan-view';
import { TwinSettingsAutosave, type TwinSettingsDraft } from './settings-autosave';
import { TwinNavigation } from './navigation';
import { TwinScanLists } from './scan-list';
import {scannerPackages, upgradeScannerPackage} from './package-upgrades';
import type {ToolPackageInfo, ToolPackages} from '@nestos/app-contracts/services';

export type {TwinWorkbenchHost} from './host';

export interface TwinWorkbenchOptions {
    host: TwinWorkbenchHost;
    service: DigitalTwinService; sidebar?: HTMLElement; editor: HTMLElement;
    initial?(request: TwinViewRequest): TwinViewSnapshot | undefined;
    /** The host observes changes before reading the default workspace and replays them via invalidateFromEvents. */
    sharedEvents?: boolean;
    connections(): Promise<Array<{ id: string; name: string }>>;
    scheduledTasks?: boolean;
    packages?: Pick<ToolPackages, 'list' | 'onChange' | 'switchVersion'>;
    showNavigationTitle?: boolean;
    projects?(): Promise<Array<{id: string; name: string}>>;
    selected(path: string): void;
}
export class TwinWorkbench {
    private workspaces: import('@nestos/app-contracts').TwinWorkspaceView[] = [];
    private sourceConnections: SourceConnections = {types: [], connections: []};
    private targets: ScannerTarget[] = [];
    private projects: Array<{id: string; name: string}> = [];
    private tools: import('@nestos/app-contracts').TwinScannerTool[] = [];
    private packages: ToolPackageInfo[] = [];
    private page: TwinPage = 'overview';
    private selectedSession = '';
    private workspaceRoute = false;
    private routeWorkspaceId = '';
    private focusPlanId?: string;
    private focusRunId?: string;
    private viewOffset = 0;
    private viewFilters: Pick<TwinViewRequest, 'query' | 'enabled' | 'kind' | 'state'> = {};
    private filterTimer?: ReturnType<typeof setTimeout>;
    private sourcesTab: TwinSourcesTab = 'plans';
    private snapshot?: TwinSnapshot;
    private connections: Array<{ id: string; name: string }> = [];
    private abort = new AbortController();
    private unsubscribe?: () => void;
    private unsubscribePackages?: () => void;
    private generation = 0;
    private busy = false;
    private loading = false;
    private refreshQueued = false;
    private visible = true;
    private eventsDirty = false;
    private dirty = false;
    private error = '';
    private message = '';
    private autosave: TwinSettingsAutosave;
    private readonly contentReload = new ContentReloadGuard();
    private readonly navigation?: TwinNavigation;
    private readonly scanLists = new TwinScanLists();
    constructor(private readonly options: TwinWorkbenchOptions) {
        this.autosave = new TwinSettingsAutosave(options.service, () => this.renderSaveState());
        if (options.sidebar) this.navigation = new TwinNavigation(options.sidebar, options.host, path => this.openResource(path), error => {
            if (this.abort.signal.aborted) return;
            this.error = label('loadError') + errorDetail(error); this.render();
        }, path => this.snapshot ? `/workspace/${encodeURIComponent(this.snapshot.workspace.id)}${path}` : path,
        options.showNavigationTitle);
    }

    async start(initialResource?: string): Promise<void> {
        const { editor } = this.options, signal = this.abort.signal;
        editor.classList.add('twin');
        editor.addEventListener('click', event => { void this.click(event); }, { signal });
        editor.addEventListener('keydown', event => this.scanTabKey(event), { signal });
        editor.addEventListener('submit', event => { event.preventDefault(); void this.submit(event); }, { signal });
        editor.addEventListener('input', event => this.search(event), { signal });
        editor.addEventListener('change', event => this.change(event), { signal });
        signal.addEventListener('abort', () => this.unsubscribePackages?.(), {once: true});
        await Promise.all([this.navigation?.start(), initialResource ? this.openResource(initialResource) : this.refresh()]);
        await this.navigation?.sync(this.navigationPath());
    }
    private change(event: Event): void {
        const control = event.target;
        if (control instanceof HTMLSelectElement && control.hasAttribute('data-twin-workspace')) {
            void this.switchWorkspace(control); return;
        }
        if (control instanceof HTMLInputElement) {
            if (control.name === 'connectionImport') { void this.loadConnection(control); return; }
            if (control.name === 'inputUpload') { void this.loadScannerUpload(control); return; }
        }
        if (scannerFieldChange(event, this.targets, this.tools)) {this.dirty = true; return;}
        if (!this.handleViewPage(event) && !this.scanLists.handle(event)) this.settingsChanged(event, true);
    }
    private async loadConnection(control: HTMLInputElement): Promise<void> {
        this.dirty = true;
        try { await this.options.host.importConnection(control); }
        catch (error) {
            if (this.abort.signal.aborted || !control.isConnected) return;
            this.options.editor.querySelector('[role=alert]')!.textContent =
                error instanceof SyntaxError ? label('connectionImportInvalid') : errorText(error);
        }
    }
    async openResource(path: string): Promise<void> {
        await this.autosave.flush();
        if (this.abort.signal.aborted) return;
        if (this.autosave.pending) { await this.navigation?.sync(this.navigationPath()); return; }
        if (path.startsWith('/workspace/')) {
            const parts = path.split('/'), id = decodeURIComponent(parts[2] ?? '');
            if (id !== this.snapshot?.workspace.id) {
                if (this.dirty || this.busy) throw new Error(label('workspaceUnsaved'));
                this.bindWorkspace(await this.options.service.openWorkspace(id));
            }
            this.workspaceRoute = true; this.routeWorkspaceId = id; path = '/' + parts.slice(3).join('/');
        }
        this.dirty = false;
        this.viewOffset = 0; this.viewFilters = {};
        const page = path.split('/')[1] as TwinPage;
        this.page = TWIN_PAGES.includes(page) ? page : 'overview';
        this.selectedSession = path.split('/')[2] ? decodeURIComponent(path.split('/')[2]) : '';
        this.sourcesTab = ['plans', 'runs', 'sources'].includes(this.selectedSession) ? this.selectedSession as TwinSourcesTab : 'plans';
        this.focusRunId = this.page === 'runs' ? this.selectedSession || undefined : undefined;
        this.focusPlanId = this.page === 'sources' && this.selectedSession.startsWith('plan:') ? this.selectedSession.slice(5) : undefined;
        this.options.selected(this.getActiveResourceId()); await this.refresh();
        if (this.focusPlanId || this.focusRunId) {
            const unlocated = this.focusPlanId ?? this.focusRunId, failure = this.error;
            this.focusPlanId = undefined; this.focusRunId = undefined;
            // Reading really failed: keep the underlying reason and expose a stable code.
            if (failure) throw Object.assign(new Error(failure), {code: 'TWIN_VIEW_READ_FAILED'});
            // The page rendered but the row was not reachable (superseded refresh or filtered list):
            // keep the destination open and report the miss instead of failing the whole navigation.
            console.warn('[DigitalTwin] Focus target unavailable in the current list', {record: unlocated});
            this.message = label('scannerFocusUnavailable'); this.render();
        }
        await this.navigation?.sync(this.navigationPath());
    }
    private navigationPath(): string {return '/' + this.page;}
    getActiveResourceId(): string { return (this.workspaceRoute && this.snapshot ? '/workspace/' + encodeURIComponent(this.routeWorkspaceId || this.snapshot.workspace.id) : '') + this.navigationPath() + (this.selectedSession ? '/' + encodeURIComponent(this.selectedSession) : ''); }
    captureRecovery(): TwinSettingsDraft | null {
        if (this.busy || this.autosave.busy)
            throw Object.assign(new Error(t('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
        const settings = this.settingsForm();
        const draft = settings && this.autosave.pending ? this.autosave.capture(settings) : null;
        const forms = [...this.options.editor.querySelectorAll('form')].filter(form => form !== settings);
        const untracked = settings && [...settings.elements].some(control => control instanceof HTMLElement
            && hasFormChanges(control) && !draft?.fields.some(field => settings.elements.namedItem(field.name) === control));
        if (untracked || forms.some(hasFormChanges))
            this.contentReload.requireConsent(this.options.editor, key => t(key as Parameters<typeof t>[0]));
        return draft;
    }
    restoreRecovery(snapshot: unknown): void {
        if (!snapshot) return;
        this.autosave.restore(this.settingsForm(), snapshot as TwinSettingsDraft,
            () => Object.assign(new Error(t('httpApp.recoveryFormChanged')), {code: 'RECOVERY_FORM_CHANGED'}));
        const settings = this.options.editor.querySelector<HTMLDetailsElement>('[data-scan-settings]');
        if (settings) settings.open = true;
        this.updateBudgetLimit();
        this.applyReadOnly();
    }
    private settingsForm() {return this.options.editor.querySelector<HTMLFormElement>('[data-form=settings]');}
    suspendForRecovery(): void {
        this.contentReload.clear(); this.autosave.suspend(); clearTimeout(this.filterTimer); this.generation++; this.abort.abort();
    }
    async destroy(): Promise<void> {
        if (!this.abort.signal.aborted) {
            await this.autosave.flush();
            if (this.autosave.pending) throw new Error(this.autosave.error || 'TWIN_SETTINGS_UNSAVED');
        }
        clearTimeout(this.filterTimer); this.generation++; this.abort.abort(); this.unsubscribe?.(); this.navigation?.destroy();
    }

    private serviceChanged(): void {
        this.eventsDirty = true;
        if (!this.visible || this.busy || this.dirty || this.error || this.autosave.pending
            || this.options.editor.querySelector('[data-scan-filter]:focus')
            || this.options.editor.querySelector('[data-form=settings]')?.contains(document.activeElement)) return;
        if (this.loading) { this.refreshQueued = true; return; }
        this.eventsDirty = false; void this.refreshDraft();
    }
    invalidateFromEvents(): void {if (!this.abort.signal.aborted) this.serviceChanged();}
    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) this.voices.forEach(voice => voice.reset());
        if (visible && this.eventsDirty && !this.abort.signal.aborted) this.serviceChanged();
    }
    private async refresh(): Promise<void> {
        if (!this.options.sharedEvents) this.unsubscribe ??= this.options.service.onChange(() => this.serviceChanged());
        this.unsubscribePackages ??= this.options.packages?.onChange?.(() => this.serviceChanged());
        const generation = ++this.generation;
        this.loading = true; this.refreshQueued = false;
        if (!this.snapshot) this.render();
        try {
            const request = this.options.service.readView ? {page: this.page, tab: this.sourcesTab, offset: this.viewOffset, ...this.viewFilters,
                ...(this.page === 'runs' && this.selectedSession ? {runId: this.selectedSession} : {})} : undefined;
            const [snapshot, connections, targets, workspaces, tools, sourceConnections, packages, projects] =
                await loadOverview(this.options, this.abort.signal, request, request && !this.workspaceRoute ? this.options.initial?.(request) : undefined);
            if (generation !== this.generation || this.abort.signal.aborted) return;
            this.projects = projects; this.packages = packages; this.tools = tools; this.sourceConnections = sourceConnections; this.snapshot = snapshot; this.connections = connections; this.targets = targets; this.workspaces = workspaces; this.error = ''; this.loading = false; this.render();
            if (this.refreshQueued && !this.dirty) void this.refreshDraft();
        } catch (error) {
            if (generation !== this.generation || this.abort.signal.aborted) return;
            console.error('[DigitalTwin] Failed to load overview data', error);
            this.loading = false;
            this.error = error instanceof Error && error.message === 'TWIN_LOAD_TIMEOUT' ? label('loadTimeout') : label('loadError') + errorDetail(error); this.render();
        }
    }
    private viewBody(snapshot: TwinSnapshot): string {
        const {connections, targets, tools, projects, sourcesTab} = this;
        const back = this.options.scheduledTasks ? button('openUpdates', 'scanRuns', 'runs') : '';
        if (this.page === 'sources') {
            if (this.options.scheduledTasks) return scheduledTasksPage(snapshot, sourcesTab, targets, tools, projects);
            const {host} = this.options;
            return scannerPackages(this.packages, tools, host)
                + scanPage(snapshot, connections, sourcesTab, targets, tools, projects)
                + host.sourceConnectionSettings(this.sourceConnections);
        }
        if (this.page === 'overview') return overview(snapshot);
        if (this.page === 'profile') return graphView(snapshot, this.selectedSession);
        if (this.page === 'runs') return back + scanRunPage(snapshot, this.selectedSession);
        return back + memories(snapshot, this.page, this.selectedSession.startsWith('scan:') ? this.selectedSession.slice(5) : undefined);
    }
    private voices: InputSurface[] = [];
    private mountVoices(): void {
        this.voices.forEach(control => control.destroy());
        this.voices = [...this.options.editor.querySelectorAll<HTMLTextAreaElement>('textarea[name=inputText], textarea[name=focus]')]
            .map(input => createInputSurface(input, {features: {voiceInput: true}, voice: voiceOptions(), signal: this.abort.signal}));
    }
    private render(): void {
        if (this.abort.signal.aborted) return;
        const expandedHistory = new Set([...this.options.editor.querySelectorAll<HTMLDetailsElement>('[data-scanner-history][open]')].map(item => item.dataset.scannerHistory));
        const previousSettings = this.options.editor.querySelector<HTMLDetailsElement>('[data-scan-settings]');
        const snapshot = this.snapshot;
        const body = snapshot ? this.viewBody(snapshot) : '';
        const title = this.options.scheduledTasks ? t('toolbox.scheduledTasks') : label(this.page);
        this.options.editor.innerHTML = `<div class="twin__body">${this.workspaces.length ? `<label>${escapeHTML(label('workspace'))}<select data-twin-workspace ${this.busy ? 'disabled' : ''}>${this.workspaces.map(space => `<option value="${escapeAttr(space.id)}" ${space.id === snapshot?.workspace?.id ? 'selected' : ''}>${escapeHTML(space.name)} · ${escapeHTML(label('workspaceKind.' + space.kind))}</option>`).join('')}</select></label>` : ''}${snapshot?.workspace?.readOnly ? `<p>${escapeHTML(label('workspaceReadOnly'))}</p>` : ''}<h2>${escapeHTML(title)}</h2>
            <p class="twin__status" role="status">${escapeHTML(this.loading ? t('status.loading') : this.busy ? label('busy') : this.message)}</p>
            <p class="twin__error" role="alert">${escapeHTML(this.error)}</p>${this.error ? `<button type="button" data-action="refresh">${escapeHTML(label('refresh'))}</button>` : ''}${body}</div>`;
        this.options.editor.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = this.busy; });
        const settings = this.options.editor.querySelector<HTMLDetailsElement>('[data-scan-settings]');
        if (settings && previousSettings && previousSettings.dataset.configured === settings.dataset.configured) settings.open = previousSettings.open;
        this.mountVoices();
        this.options.editor.querySelectorAll<HTMLFormElement>('[data-form=scanPlan]').forEach(form => {updateInputMode(form); updateExecutorMode(form);});
        this.options.editor.querySelectorAll<HTMLDetailsElement>('[data-scanner-history]').forEach(item => {item.open = expandedHistory.has(item.dataset.scannerHistory);});
        this.restoreViewLists();
        if (this.focusPlanId && this.scanLists.reveal(this.options.editor, this.focusPlanId)) this.focusPlanId = undefined;
        if (this.focusRunId) {
            const row = [...this.options.editor.querySelectorAll<HTMLElement>('[data-scan-run]')].find(row => row.dataset.scanRun === this.focusRunId);
            if (row) {row.tabIndex = -1; row.setAttribute('data-assistant-focus', 'true'); row.scrollIntoView?.({block: 'center'}); row.focus({preventScroll: true}); this.focusRunId = undefined;}
        }
        this.renderSaveState();
        this.applyReadOnly();
        formBaseline(this.options.editor)();
        if (this.page === 'memories' && this.selectedSession) {
            const card = [...this.options.editor.querySelectorAll<HTMLElement>('[data-memory]')].find(item => item.dataset.memory === this.selectedSession);
            card?.scrollIntoView?.({ block: 'center' });
            card?.querySelector<HTMLFormElement>('form[data-form=correct]')?.closest('details')?.setAttribute('open', '');
        }
    }
    private applyReadOnly(): void {
        if (!this.snapshot?.workspace?.readOnly) return;
        this.options.editor.querySelectorAll<HTMLInputElement>('form input, form textarea, form select, form button:not([data-action=discardRecoveredSettings])')
            .forEach(control => {control.disabled = true;});
        const readActions = new Set(['addShortcut', 'refresh', 'scanTab', 'openEntity', 'openMemories', 'openProfile', 'openUpdates', 'openScanResults', 'openScanRun', 'discardRecoveredSettings']);
        this.options.editor.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach(button => {
            if (!readActions.has(button.dataset.action!)) button.disabled = true;
        });
    }
    private bindWorkspace(next: DigitalTwinService): void {
        this.unsubscribe?.(); this.options.service = next;
        this.autosave = new TwinSettingsAutosave(next, () => this.renderSaveState());
        this.unsubscribe = next.onChange(() => this.serviceChanged());
    }
    private async switchWorkspace(control: HTMLSelectElement): Promise<void> {
        if (this.busy) return;
        await this.autosave.flush();
        if (this.autosave.pending || this.dirty) {
            control.value = this.snapshot?.workspace.id ?? '';
            this.options.editor.querySelector('[role=alert]')!.textContent = label('workspaceUnsaved'); return;
        }
        const generation = ++this.generation;
        this.busy = true; control.disabled = true;
        try {
            const next = await this.options.service.openWorkspace(control.value);
            const request: TwinViewRequest = {page: 'sources', tab: this.page === 'sources' ? this.sourcesTab : 'runs'};
            const snapshotRead = this.options.scheduledTasks && next.readView ? next.readView(request) : next.snapshot();
            const [snapshot, targets, spaces, sourceConnections, tools] = await Promise.all([snapshotRead, next.scannerTargets(), next.workspaces(),
                this.options.scheduledTasks ? undefined : next.listSourceConnections(), next.collectionTools()]);
            if (this.abort.signal.aborted || generation !== this.generation) return;
            if (sourceConnections) this.sourceConnections = sourceConnections;
            this.bindWorkspace(next); this.workspaceRoute = true;
            if (this.options.scheduledTasks) {this.page = 'sources'; this.sourcesTab = request.tab!; this.viewOffset = 0; this.viewFilters = {};}
            this.tools = tools; this.snapshot = snapshot; this.routeWorkspaceId = snapshot.workspace.id; this.targets = targets; this.workspaces = spaces; this.error = ''; this.selectedSession = ''; this.options.selected(this.getActiveResourceId());
        } catch (error) {this.error = errorText(error);}
        finally {this.busy = false; if (!this.abort.signal.aborted) this.render();}
    }
    private async act(action: () => Promise<unknown>, refreshFailure = false): Promise<void> {
        if (this.busy) return;
        if (this.autosave.pending) await this.autosave.flush();
        if (this.autosave.pending) return;
        this.generation++;
        this.busy = true; this.error = ''; this.message = '';
        const frozen = [...this.options.editor.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-form=scanPlan] input, [data-form=scanPlan] select, [data-form=scanPlan] textarea')]
            .map(control => ({control, disabled: control.disabled}));
        frozen.forEach(({control}) => {control.disabled = true;});
        this.options.editor.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true; });
        try { await action(); this.busy = false; this.dirty = false; await this.refresh(); }
        catch (error) {
            this.busy = false; this.error = errorText(error);
            frozen.forEach(({control, disabled}) => {control.disabled = disabled;});
            if (this.abort.signal.aborted) return;
            if (refreshFailure) await this.refreshDraft();
            this.options.editor.querySelector<HTMLElement>('[role=alert]')!.textContent = this.error;
            this.options.editor.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = false; });
            this.options.editor.querySelectorAll<HTMLFormElement>('[data-form=scanPlan]').forEach(form => {updateInputMode(form); updateExecutorMode(form);});
            this.restoreViewLists();
            if (this.focusPlanId && this.scanLists.reveal(this.options.editor, this.focusPlanId)) this.focusPlanId = undefined;
            const retry = document.createElement('button'); retry.type = 'button'; retry.dataset.action = 'refresh'; retry.textContent = label('refresh');
            this.applyReadOnly();
            if (!this.options.editor.querySelector('[data-action=refresh]')) this.options.editor.querySelector('[role=alert]')!.after(retry);
        }
    }
    private handleViewPage(event: Event): boolean {
        if (!this.options.service.readView || !(event.target instanceof HTMLElement)) return false;
        const control = event.target.closest<HTMLElement>('[data-view-page], [data-server-page] [data-scan-filter]');
        if (!control) return false;
        if (control.dataset.viewPage && event.type === 'click') {
            this.viewOffset = Math.max(0, this.viewOffset + (control.dataset.viewPage === 'next' ? 20 : -20));
        } else if (control.matches('[data-scan-filter]') && ['input', 'change'].includes(event.type)) {
            const field = control.dataset.scanFilter as keyof typeof this.viewFilters;
            this.viewFilters[field] = (control as HTMLInputElement).value; this.viewOffset = 0;
        } else return false;
        clearTimeout(this.filterTimer);
        this.filterTimer = setTimeout(() => {if (!this.abort.signal.aborted) void this.refreshDraft();}, event.type === 'input' ? 250 : 0);
        return true;
    }
    private async click(event: Event): Promise<void> {
        if (this.handleViewPage(event) || this.scanLists.handle(event)) return;
        const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
        if (!target || this.busy) return;
        const { action = '', id = '' } = target.dataset;
        if (action === 'addShortcut') return this.addScannerShortcut(id);
        await this.handleAction(event, target, action, id);
    }
    private addScannerShortcut(id: string): void {
        const plan = this.snapshot?.scans.plans.find(plan => plan.id === id);
        if (plan && this.snapshot) this.options.host.addScannerShortcut({
            title: plan.data.name, context: this.snapshot.workspace.name, workspaceId: this.snapshot.workspace.id, scannerId: id,
        });
    }
    private async handleAction(event: Event, target: HTMLButtonElement, action: string, id: string): Promise<void> {
        if (action === 'retrySettings') return this.autosave.flush(true);
        if (action === 'discardRecoveredSettings' && this.autosave.discardRestored()) return this.refreshDraft(false);
        if (action === 'refresh') return this.refreshDraft();
        if (action === 'upgradeScannerPackage' && this.options.packages) {
            return this.act(() => upgradeScannerPackage(this.options.packages!, id, target.dataset.version!, target.dataset.expected!), true);
        }
        if (!this.snapshot) return;
        const page = this.actionPage(action, id);
        if (page) {
            if (action === 'openEntity') event.preventDefault();
            return this.openResource(page);
        }
        await this.handleCommand(target, action, id);
    }
    private actionPage(action: string, id: string): string | undefined {
        if (action === 'openEntity') return '/profile/' + id;
        if (action === 'openMemories') return '/memories/' + id;
        if (action === 'openScanRun') return '/runs/' + encodeURIComponent(id);
        if (action === 'openScanResults') return '/memories/' + encodeURIComponent('scan:' + id);
        if (action === 'openUpdates') return id === 'runs' ? '/sources/runs' : '/sources';
        if (action === 'openProfile') return '/profile';
    }
    private async handleCommand(target: HTMLButtonElement, action: string, id: string): Promise<void> {
        if (action === 'scanTab') return this.switchScanTab(id as TwinSourcesTab);
        if (action === 'previewRule') return this.previewRule(target.closest('form')!);
        if (action === 'previewSource') return this.preview(target.closest('form')!);
        if (action === 'analyze') { void this.analyze(id); return; }
        const commands: Record<string, () => Promise<unknown>> = {
            cancelJob: () => this.options.service.cancelAnalysis(id),
            runScanPlan: () => this.options.service.runScanPlan(id), cancelScanRun: () => this.options.service.cancelScanRun(id),
            pauseScanPlan: () => this.scanPlanCommand(action, id), enableScanPlan: () => this.scanPlanCommand(action, id),
            removeSourceConnection: () => this.options.service.removeSourceConnection(id),
            removeScanPlan: () => this.scanPlanCommand(action, id),
            revokeSource: () => this.sourceCommand(action, id), enableSource: () => this.sourceCommand(action, id),
            removeSource: () => this.sourceCommand(action, id),
            confirm: () => this.memoryCommand(action, id), reject: () => this.memoryCommand(action, id),
            dispute: () => this.memoryCommand(action, id), suppress: () => this.memoryCommand(action, id), forget: () => this.forget(id),
            forgetSubject: () => this.forgetScope({ subjectId: id }), forgetProject: () => this.forgetScope({ project: id }),
        };
        if (commands[action]) await this.act(commands[action], ['forget', 'forgetSubject', 'forgetProject', 'removeSource', 'suppress', 'removeScanPlan'].includes(action));
    }
    private async switchScanTab(tab: TwinSourcesTab): Promise<void> {
        await this.autosave.flush();
        if (this.autosave.pending || this.abort.signal.aborted || this.page !== 'sources') return;
        this.sourcesTab = tab; this.selectedSession = tab;
        if (this.options.service.readView) {this.viewOffset = 0; this.viewFilters = {}; this.options.selected(this.getActiveResourceId()); await this.refreshDraft(); return;}
        const root = this.options.editor;
        root.querySelectorAll<HTMLButtonElement>('[data-action="scanTab"]').forEach(button => {
            button.setAttribute('aria-selected', String(button.dataset.id === tab));
            button.tabIndex = button.dataset.id === tab ? 0 : -1;
        });
        root.querySelectorAll<HTMLElement>('[data-scan-panel]').forEach(panel => { panel.hidden = panel.dataset.scanPanel !== tab; });
        this.options.selected(this.getActiveResourceId());
    }
    private scanTabKey(event: KeyboardEvent): void {
        if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-action="scanTab"]')) return;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const tabs = [...this.options.editor.querySelectorAll<HTMLButtonElement>('[data-action="scanTab"]')];
        const current = tabs.indexOf(event.target as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
            : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        event.preventDefault(); tabs[index]?.focus(); tabs[index]?.click();
    }
    private async scanPlanCommand(action: string, id: string): Promise<void> {
        const plan = this.snapshot!.scans.plans.find(item => item.id === id)!;
        if (action === 'removeScanPlan') {
            if (window.confirm(label('removeScanPlanConfirm'))) await this.options.service.removeScanPlan(id, plan.revision);
        } else {
            if (action === 'enableScanPlan' && !plan.data.rules && !window.confirm(label('scanConsent'))) return;
            await this.options.service.setScanPlanEnabled(id, plan.revision, action === 'enableScanPlan');
        }
    }

    private async sourceCommand(action: string, id: string): Promise<void> {
        const source = this.snapshot!.sources.find(item => item.id === id)!;
        if (action !== 'removeSource') return this.options.service.setSourceEnabled(id, source.revision, action === 'enableSource');
        if (!window.confirm(label('removeSourceConfirm'))) return;
        await this.options.service.removeSource(id, source.revision); this.message = label('sourceRemoved');
    }
    private async memoryCommand(action: string, id: string): Promise<void> {
        const memory = this.snapshot!.memories.find(item => item.id === id)!;
        if (action !== 'suppress') return this.options.service.review(id, memory.revision, action as 'confirm' | 'reject' | 'dispute');
        if (!window.confirm(label('suppressConfirm'))) return;
        await this.options.service.suppress(id, memory.revision); this.message = label('suppressed');
    }
    private async refreshDraft(keepSettings = true): Promise<void> {
        const active = document.activeElement as HTMLInputElement | null;
        const filter = active?.matches('[data-server-page] [data-scan-filter]') ? {field: active.dataset.scanFilter!, start: active.selectionStart, end: active.selectionEnd} : undefined;
        const resource = this.getActiveResourceId();
        const selector = keepSettings ? 'form:not([data-form=sourceConnection])' : 'form:not([data-form=sourceConnection], [data-form=settings])';
        const drafts = [...this.options.editor.querySelectorAll<HTMLFormElement>(selector)].map(form => ({
            key: `${form.dataset.form}:${form.dataset.id ?? ''}`, open: form.closest('details')?.open,
            values: hasFormChanges(form) || form.dataset.form === 'settings' && this.autosave.pending ? [...new FormData(form).entries()] : undefined,
        }));
        await this.refresh();
        if (resource !== this.getActiveResourceId()) return;
        if (filter) {
            const control = this.options.editor.querySelector<HTMLInputElement>(`[data-server-page] [data-scan-filter="${filter.field}"]`);
            control?.focus({preventScroll: true});
            if (control instanceof HTMLInputElement && filter.start !== null) control.setSelectionRange(filter.start, filter.end);
        }
        for (const form of this.options.editor.querySelectorAll<HTMLFormElement>('form')) {
            const draft = drafts.find(item => item.key === `${form.dataset.form}:${form.dataset.id ?? ''}`);
            if (!draft) continue;
            if (draft.open && form.dataset.form !== 'settings') form.closest('details')?.setAttribute('open', '');
            if (!draft.values) continue;
            for (const control of form.elements) {
                if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement)) continue;
                if (control instanceof HTMLInputElement && control.type === 'file') continue;
                const values = draft.values.filter(([name]) => name === control.name).map(([, value]) => String(value));
                if (control instanceof HTMLInputElement && control.type === 'checkbox') control.checked = values.includes(control.value);
                else if (values.length) {
                    control.value = values[0];
                    if (control.name === 'executor' || control.name === 'collection') scannerFieldChange({target: control} as unknown as Event, this.targets, this.tools);
                }
            }
            if (form.dataset.form === 'scanPlan') updateInputMode(form);
        }
    }
    private async analyze(id: string): Promise<void> {
        // Keep controls available while a model call is in flight so users can cancel or revoke it.
        try { await this.options.service.analyze(id); }
        catch (error) { this.error = errorText(error); }
        await this.refresh();
    }
    private async forget(id: string): Promise<void> {
        const sessions = await this.options.service.forgetPreview(id);
        if (!window.confirm(label('forgetConfirm'))) return;
        const deleteSessions = sessions.length && window.confirm(label('deleteSessionsConfirm') + '\n' + sessions.join('\n')) ? sessions : [];
        const result = await this.options.service.forget(id, deleteSessions);
        this.message = result.retainedSessions.length ? label('forgottenWithCopies') : label('forgotten');
    }
    private async forgetScope(scope: { subjectId?: string; project?: string }): Promise<void> {
        const preview = await this.options.service.forgetScopePreview(scope);
        if (!window.confirm(label('forgetScopeConfirm') + ' (' + preview.ids.length + ')')) return;
        const sessions = preview.sessions.length && window.confirm(label('deleteSessionsConfirm') + '\n' + preview.sessions.join('\n')) ? preview.sessions : [];
        const result = await this.options.service.forgetScope(scope, sessions);
        this.message = result.retainedSessions.length ? label('forgottenWithCopies') : label('forgotten');
    }
    private async preview(form: HTMLFormElement): Promise<void> {
        try {
            const content = await this.options.service.previewSource(sourceSpec(new FormData(form)));
            if (this.abort.signal.aborted || !form.isConnected) return;
            const preview = form.querySelector<HTMLElement>('[data-preview]')!;
            preview.textContent = content.text.slice(0, 4000) + (content.text.length > 4000 ? '\n' + label('previewTruncated') : '');
        } catch (error) {
            this.error = errorText(error);
            const alert = this.options.editor.querySelector<HTMLElement>('[role=alert]');
            if (alert && !this.abort.signal.aborted) alert.textContent = this.error;
        }
    }
    private async submit(event: Event): Promise<void> {
        const form = event.target as HTMLFormElement, data = new FormData(form), snapshot = this.snapshot;
        if (!snapshot) return;
        if (form.dataset.form === 'settings') { await this.autosave.flush(true); return; }
        const service = this.options.service, kind = form.dataset.form ?? '';
        const handlers: Record<string, () => Promise<unknown>> = {
            mergePeople: () => service.mergePeople(form.dataset.id!, field(data, 'mergeTarget')),
            source: () => service.addSource(sourceSpec(data), field(data, 'connectionId')),
            memory: () => service.addMemory(memoryInput(data)),
            sourceConnection: () => service.saveSourceConnection({id: field(data, 'id'), type: form.dataset.type!, name: field(data, 'name'),
                values: Object.fromEntries([...form.querySelectorAll<HTMLInputElement>('[data-connection-field]')].map(control => [control.name, String(data.get(control.name) ?? '')]))}),
            scanPlan: async () => {
                const id = await this.saveScanPlan(form, data);
                if ((event as SubmitEvent).submitter?.hasAttribute('data-run-scanner')) await service.runScanPlan(id);
            },
            execution: () => this.saveMemory(form, data), correct: () => this.saveMemory(form, data),
        };
        await this.act(async () => {
            if (kind === 'source' && data.get('consent') !== 'on') throw new Error('TWIN_CONSENT_REQUIRED');
            await handlers[kind]?.();
        });
    }
    private async loadScannerUpload(control: HTMLInputElement): Promise<void> {
        const file = control.files?.[0], form = control.closest<HTMLFormElement>('[data-form=scanPlan]');
        if (!file || !form) return;
        this.dirty = true;
        try {
            if (file.size > 128 * 1024) throw new Error(label('scannerUploadInvalid'));
            const text = await readScannerFile(file);
            if (!control.isConnected || control.files?.[0] !== file || this.abort.signal.aborted) return;
            form.querySelector<HTMLTextAreaElement>('[name=inputText]')!.value = text;
            form.querySelector<HTMLSelectElement>('[name=inputMode]')!.value = 'text'; updateInputMode(form);
        } catch (error) {
            if (control.isConnected && !this.abort.signal.aborted) {
                this.error = errorText(error);
                this.options.editor.querySelector('[role=alert]')!.textContent = this.error;
            }
        }
    }
    private async saveScanPlan(form: HTMLFormElement, data: FormData) {
        const plan = this.snapshot!.scans.plans.find(item => item.id === form.dataset.id);
        const collectOnly = field(data, 'mode') === 'collect';
        const input: TwinScanRuleInput = {collection: readCollectionExecutor(form, this.targets, this.tools), mode: field(data, 'mode') === 'collect' ? 'collect' : 'analyze',
            maxOutputTokens: field(data, 'maxOutputTokens').trim() ? Number(data.get('maxOutputTokens')) : undefined, executor: collectOnly ? undefined : readScannerExecutor(form, this.targets), name: field(data, 'name'), focus: field(data, 'focus'), include: lines(data, 'include'), exclude: lines(data, 'exclude'),
            kinds: collectOnly ? [...TWIN_KINDS] : data.getAll('kinds').map(String) as TwinScanRuleInput['kinds'],
            trigger: field(data, 'trigger') as TwinScanRuleInput['trigger'], autoConfirm: data.get('autoConfirm') === 'on',
            runTokenLimit: field(data, 'runTokenLimit').trim() ? Number(data.get('runTokenLimit')) : null,
            anchorMinuteUtc: field(data, 'trigger') === 'interval' && data.get('anchorUtc')
                ? Date.parse('1970-01-01T' + data.get('anchorUtc') + 'Z') / 60000 : undefined,
            intervalMinutes: Number(data.get('intervalMinutes')), enabled: data.get('enabled') === 'on' };
        const mode = field(data, 'inputMode');
        if (mode === 'existing' && plan) return this.options.service.saveScanPlan(plan.id, plan.revision,
            {...plan.data, name: input.name, focus: input.focus, executor: input.executor, mode: input.mode ?? plan.data.mode, maxOutputTokens: input.maxOutputTokens, trigger: input.trigger ?? plan.data.trigger,
                enabled: input.enabled, autoConfirm: input.autoConfirm, runTokenLimit: input.runTokenLimit ?? undefined, anchorMinuteUtc: input.anchorMinuteUtc, intervalMinutes: input.intervalMinutes});
        if (mode === 'text') input.input = {kind: 'text', text: field(data, 'inputText')};
        if (mode === 'file') input.input = {kind: 'file', path: field(data, 'inputFilePath')};
        if (mode === 'upload') {
            const file = form.querySelector<HTMLInputElement>('[name=inputUpload]')!.files?.[0];
            if (!file || file.size > 128 * 1024) throw new Error(label('scannerUploadInvalid'));
            input.input = {kind: 'text', text: await readScannerFile(file)};
        }
        return this.options.service.saveScanRule(plan?.id ?? null, plan?.revision ?? null, input);
    }
    private async previewRule(form: HTMLFormElement): Promise<void> {
        try {
            const data = new FormData(form), preview = await this.options.service.previewScanRule({ include: lines(data, 'include'), exclude: lines(data, 'exclude') });
            if (!form.isConnected || this.abort.signal.aborted) return;
            form.querySelector('[data-preview]')!.textContent = preview.resources.map(resource =>
                `${resource.projectName ? resource.projectName + ' (' + resource.projectId + ')' : resource.projectId} · ${resource.kind} · ${resource.path ?? resource.sessionId ?? resource.target}`).join('\n') || label('noMatches');
            form.querySelector('[data-preview]')!.textContent += '\n\n' + label('excludedSources') + '\n' + (preview.excluded.map(resource => `${resource.projectName ?? resource.projectId} · ${resource.path ?? resource.sessionId ?? resource.target}`).join('\n') || label('empty'));
            if (preview.errors.length) form.querySelector('[data-preview]')!.textContent += '\n' + label('scanIncomplete') + ': ' + preview.errors.join(', ');
        } catch (error) { this.error = errorText(error); this.options.editor.querySelector('[role=alert]')!.textContent = this.error; }
    }

    private async saveMemory(form: HTMLFormElement, data: FormData): Promise<void> {
        const memory = this.snapshot!.memories.find(item => item.id === form.dataset.id)!;
        if (form.dataset.form === 'execution') return this.options.service.linkExecution(memory.id, memory.revision,
            { sessionId: field(data, 'executionSessionId'), taskId: field(data, 'executionTaskId') });
        await this.options.service.review(memory.id, memory.revision, 'correct', memoryInput(data));
    }
    private search(event: Event): void {
        if (this.handleViewPage(event) || this.scanLists.handle(event)) return;
        const input = event.target as HTMLInputElement;
        if (input.closest('[data-form=settings]')) { this.settingsChanged(event, false); return; }
        if (!input.matches('[data-search]')) { if (input.closest('form')) this.dirty = true; return; }
        const query = input.value.trim().toLowerCase();
        this.options.editor.querySelectorAll<HTMLElement>('[data-search-text]').forEach(card => { card.hidden = !card.dataset.searchText?.includes(query); });
    }
    private settingsChanged(event: Event, immediate: boolean): void {
        const control = event.target;
        if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement)
            || !control.closest('[data-form=settings]')) return;
        this.generation++; this.loading = false; this.refreshQueued = false;
        if (control.name === 'budgetUnlimited') this.updateBudgetLimit();
        this.autosave.edit(control, immediate || control instanceof HTMLSelectElement || control.type === 'checkbox');
    }
    private updateBudgetLimit(): void {
        const root = this.options.editor;
        const unlimited = root.querySelector<HTMLInputElement>('[name=budgetUnlimited]')?.checked ?? false;
        const limit = root.querySelector<HTMLElement>('[data-budget-limit]');
        const amount = root.querySelector<HTMLInputElement>('[name=tokenLimit]');
        if (limit) limit.hidden = unlimited;
        if (amount) amount.disabled = unlimited;
    }
    private restoreViewLists(): void {
        this.scanLists.restore(this.options.editor);
        this.options.editor.querySelectorAll<HTMLButtonElement>('[data-view-page]').forEach(button => {
            const page = this.page === 'sources' && this.sourcesTab === 'sources' ? this.snapshot?.pagination?.sources : this.selectedSession && this.page === 'runs' ? this.snapshot?.pagination?.jobs : this.snapshot?.pagination?.runs;
            if (page) button.disabled = this.busy || (button.dataset.viewPage === 'previous' ? page.offset === 0 : page.offset + page.limit >= page.total);
        });
        const remoteList = this.options.editor.querySelector('[data-server-page]');
        const page = this.snapshot?.pagination?.sources;
        if (remoteList && page) {
            remoteList.querySelector('[data-scan-list-count]')!.textContent = t('twin.scanListCount', {shown: this.snapshot!.sources.length, matched: page.total, total: page.all ?? page.total});
            (remoteList.querySelector('[data-scan-no-matches]') as HTMLElement).hidden = page.total > 0 || (page.all ?? page.total) === 0;
        }
        remoteList?.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-scan-filter]').forEach(control => {
            control.value = this.viewFilters[control.dataset.scanFilter as keyof typeof this.viewFilters] ?? '';
        });
    }
    private renderSaveState(): void {
        const status = this.options.editor.querySelector<HTMLElement>('[data-save-status]');
        if (!status) return;
        status.dataset.state = this.autosave.state;
        status.textContent = label(`autosave.${this.autosave.state}`);
        const error = this.options.editor.querySelector<HTMLElement>('[data-save-error]');
        if (error) error.textContent = this.autosave.error ? errorText(new Error(this.autosave.error)) : '';
        const retry = this.options.editor.querySelector<HTMLButtonElement>('[data-action=retrySettings]');
        if (retry) {
            retry.hidden = !['failed', 'restored'].includes(this.autosave.state);
            retry.textContent = label(this.autosave.state === 'restored' ? 'saveRecoveredSettings' : 'retrySave');
        }
        const discard = this.options.editor.querySelector<HTMLButtonElement>('[data-action=discardRecoveredSettings]');
        if (discard) discard.hidden = this.autosave.state !== 'restored';
    }
}
const lines = (data: FormData, key: string) => String(data.get(key) ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
function sourceSpec(data: FormData): TwinSourceSpec {
    const kind = field(data, 'kind') as TwinSourceSpec['kind'];
    return { kind, target: kind === 'session' ? field(data, 'sessionTarget') : field(data, 'target'), label: field(data, 'label') };
}
function errorText(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    const specific = code === 'TWIN_CONNECTION_REQUIRED' ? 'connectionRequired' : code === 'TWIN_INVALID_SCAN_RULE' ? 'invalidScanRule' : 'operationError';
    return label(specific) + errorDetail(error);
}
function errorDetail(error: unknown): string {
    const code = error instanceof Error ? error.message : String(error);
    const known = /^TWIN_[A-Z_]+$|^Twin |^Unsupported Twin (?:schema|layout)$/.test(code);
    return known || /^TOOL_PACKAGE_[A-Z_]+$/.test(code) ? ' (' + code + ')' : '';
}
