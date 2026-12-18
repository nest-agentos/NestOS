import './session-monitor.css';
import {compareRecentSessions, sessionMonitorBatchSize} from '@nestos/app-contracts';
import type {SessionMonitorInterest, SessionMonitorPage, SessionMonitorPhase, SessionMonitorResult} from '@nestos/app-contracts/services';
import {ACTION_ICONS, createModuleLogger, FILE_BROWSER_ICONS, getLocale, randomUUID, t} from '@nestos/common';
import {createChatComposerInput, createOutputView, type ComposerInputHandle} from '@nestos/llm-ui-adapter/independent';
import {workbenchTimestamp} from '../workbench/directory-presentation';
import type {SendMonitorInstruction} from './session-monitor-send';
import {
    isActiveMonitorPhase, isAttentionPhase, monitorPhaseGlyph, monitorPhaseGroup, monitorPhaseLabel, monitorPhasePriority,
    type MonitorCardPhase, type MonitorFilterGroup,
} from './session-monitor-status';

import type {BlackboardVisits} from './blackboard-visits';
import {monitorWaitLabel} from './session-monitor-status';

type Read = (interests: SessionMonitorInterest[]) => Promise<SessionMonitorResult[]>;
type Observe = (changed: (sessionId?: string) => void) => () => void;

export interface MonitoredSession {
    sessionId: string;
    path: string;
    title: string;
    projectId?: string;
    projectName?: string;
    harnessLabel?: string;
    phase?: SessionMonitorPhase;
    activityAt?: number;
}

export interface SessionMonitorOptions {
    visits?: BlackboardVisits;
    onBack?: () => void;
    onClose?: () => void;
    send?: SendMonitorInstruction;
    initialDense?: boolean;
    recentOverview?: boolean;
    initialAttentionFirst?: boolean;
    onSessionsChange?(sessions: MonitoredSession[]): void;
    onPreferencesChange?(prefs: {dense: boolean; attentionFirst: boolean}): void;
}

const log = createModuleLogger('session-monitor');
const FILTER_KEYS: readonly ('all' | MonitorFilterGroup)[] = ['all', 'attention', 'running', 'failed', 'completed', 'idle'];

function button(label: string, run: () => void, className?: string) {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    if (className) control.className = className;
    control.onclick = run;
    return control;
}

function logCode(error: unknown) {
    const raw = (error as {code?: unknown} | null)?.code;
    return typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'SESSION_MONITOR_READ_FAILED';
}

interface CardCallbacks {
    visits?: BlackboardVisits;
    open(): Promise<void>;
    select(): void;
    retry(): void;
    dismiss(): void;
    active(): boolean;
    onStateChange(): void;
    selectable: boolean;
}

class MonitorCard {
    readonly element = document.createElement('section');
    private readonly badge = button('', () => {void this.openBoard();}, 'session-monitor__board');
    private readonly detail = document.createElement('span');
    private readonly offSeen?: () => void;
    private board?: SessionMonitorPage['blackboard'];
    private readonly status = document.createElement('span');
    private readonly statusDot = document.createElement('span');
    private readonly statusText = document.createElement('span');
    private readonly meta = document.createElement('div');
    private readonly time = document.createElement('time');
    private readonly title: HTMLButtonElement;
    private readonly handleAction: HTMLButtonElement;
    private readonly retryAction: HTMLButtonElement;
    private readonly dismissAction: HTMLButtonElement;
    private readonly older: HTMLButtonElement;
    private readonly latest: HTMLButtonElement;
    private readonly output;
    private _branch?: string;
    private _title: string;
    private before?: string;
    private entries: SessionMonitorPage['output'] = [];
    private paging = false;
    private _phase: MonitorCardPhase;

    constructor(readonly session: MonitoredSession, private readonly read: Read, private readonly callbacks: CardCallbacks) {
        this._phase = session.phase ?? 'loading';
        this._title = session.title;
        this.element.className = 'session-monitor__card';
        this.element.dataset.selected = 'false';
        this.element.dataset.selectable = callbacks.selectable ? 'true' : 'false';
        this.element.setAttribute('aria-selected', 'false');
        this.title = button(session.title, () => {void callbacks.open().catch(error => this.fail(error));}, 'session-monitor__card-title');
        this.title.title = `${session.title} · ${t('workbench.monitor.openSession')}`;
        this.handleAction = button(t('workbench.monitor.handleNow'), () => {void callbacks.open().catch(error => this.fail(error));}, 'session-monitor__action');
        this.retryAction = button(t('workbench.monitor.retry'), () => callbacks.retry(), 'session-monitor__retry');
        this.dismissAction = button(ACTION_ICONS.close, () => callbacks.dismiss(), 'session-monitor__dismiss');
        this.dismissAction.title = t('workbench.monitor.removeCard');
        this.dismissAction.setAttribute('aria-label', t('workbench.monitor.removeCard'));
        this.older = button(t('workbench.monitor.older'), () => {void this.loadOlder();}, 'session-monitor__older');
        this.older.hidden = true;
        this.latest = button(t('workbench.monitor.latest'), () => this.output.scrollToEnd(), 'session-monitor__latest');
        this.latest.hidden = true;
        this.badge.hidden = this.detail.hidden = true;
        this.detail.className = 'session-monitor__wait';
        this.offSeen = callbacks.visits?.observe(() => this.syncBadge());
        this.output = this.buildLayout();
        this.bindSelection();
        this.setTimestamp(session.activityAt);
        this.applyPhase(this._phase, session.phase ? monitorPhaseLabel(session.phase) : t('workbench.monitor.loading'));
    }

    get phase(): MonitorCardPhase {return this._phase;}
    get branch(): string | undefined {return this._branch;}
    get displayTitle(): string {return this._title;}

    setDismissible(visible: boolean) {
        this.dismissAction.hidden = !visible;
    }

    setSelected(selected: boolean) {
        this.element.dataset.selected = selected ? 'true' : 'false';
        this.element.setAttribute('aria-selected', selected ? 'true' : 'false');
    }

    update(page: SessionMonitorPage) {
        const previous = this._phase;
        const first = this.entries.findIndex(row => page.output.some(item => item.id === row.id));
        if (this._branch !== page.branch || first < 0) {
            this.before = page.before;
            this.entries = page.output;
        } else {
            this.entries = [...this.entries.slice(0, first), ...page.output];
        }
        this._branch = page.branch;
        this._title = page.title;
        this.session.title = page.title;
        if (page.activityAt) this.session.activityAt = page.activityAt;
        this.title.textContent = page.title;
        this.title.title = `${page.title} · ${t('workbench.monitor.openSession')}`;
        this.setTimestamp(page.activityAt ?? this.session.activityAt);
        const label = monitorPhaseLabel(page.phase, page.pending, page.activity);
        const tip = page.phase === 'running' && page.activity ? `${t('workbench.monitor.running')} · ${label}` : label;
        this.board = page.blackboard;
        this.syncBadge();
        const detail = monitorWaitLabel(page.wait);
        this.detail.hidden = !detail;
        this.detail.textContent = this.detail.title = detail;
        this.applyPhase(page.phase, label, detail ? tip + ' · ' + detail : tip);
        this.output.setEmptyText(page.phase === 'running' ? t('workbench.monitor.waitingOutput') : t('workbench.monitor.emptyOutput'));
        if (previous === 'running' && (isAttentionPhase(page.phase) || page.phase === 'completed')) this.flash();
        this.render();
        this.callbacks.onStateChange();
    }

    fail(error: unknown) {
        const code = logCode(error);
        if (code === 'ENOENT' || code === 'EACCES') {
            this.before = undefined;
            this.entries = [];
            this.render();
        }
        this.board = undefined;
        this.badge.hidden = this.detail.hidden = true;
        this.applyPhase('error', t('workbench.monitor.failedRead', {code}));
        this.callbacks.onStateChange();
    }

    private syncBadge() {
        const {board, branch, badge} = this;
        badge.hidden = !board?.count || !branch;
        if (!board?.count || !branch) return;
        badge.textContent = t('workbench.monitor.board', {count:board.count});
        badge.title = t('workbench.monitor.openBoard');
        badge.dataset.unread = 'false';
        badge.setAttribute('aria-label',badge.textContent + ' · ' + badge.title);
        void this.callbacks.visits?.unread(this.session.sessionId,branch,board.revision).then(unread => {
            if (this.board !== board || !unread) return;
            badge.dataset.unread = 'true';
            badge.title = t('workbench.monitor.boardUpdated');
            badge.setAttribute('aria-label',badge.textContent + ' · ' + badge.title);
        });
    }

    private async openBoard() {
        const {board, branch} = this;
        if (!board || !branch) return;
        try {
            await this.callbacks.open();
            this.callbacks.visits?.reveal(this.session.sessionId,branch,board.revision);
        } catch (error) {this.fail(error);}
    }

    dispose() {
        this.offSeen?.();
        this.output.dispose();
    }

    private bindSelection() {
        if (!this.callbacks.selectable) return;
        this.element.addEventListener('click', event => {
            const target = event.target as HTMLElement | null;
            if (target?.closest('button, a, input, textarea, select')) return;
            if (window.getSelection?.()?.toString()) return;
            this.callbacks.select();
        });
    }

    private buildLayout() {
        const header = document.createElement('header');
        header.className = 'session-monitor__card-header';
        const identity = document.createElement('div');
        identity.className = 'session-monitor__card-identity';
        this.meta.className = 'session-monitor__card-meta';
        this.populateMeta();
        const titleLine = document.createElement('div');
        titleLine.className = 'session-monitor__title-line';
        titleLine.append(this.title, this.badge);
        identity.append(titleLine, this.meta, this.detail);

        const controls = document.createElement('div');
        controls.className = 'session-monitor__card-controls';
        this.status.className = 'session-monitor__status';
        this.statusDot.className = 'session-monitor__status-dot';
        this.statusDot.setAttribute('aria-hidden', 'true');
        this.statusText.className = 'session-monitor__status-label';
        this.status.append(this.statusDot, this.statusText);
        controls.append(this.status, this.handleAction, this.retryAction, this.dismissAction);
        header.append(identity, controls);

        const body = document.createElement('div');
        body.className = 'session-monitor__body';
        const output = createOutputView(body, this.session.title, {
            emptyText: t('workbench.monitor.loading'),
            onFollowChange: (following, hasUnread) => {
                this.latest.hidden = following;
                this.latest.dataset.unread = hasUnread ? 'true' : 'false';
                this.latest.textContent = hasUnread ? `↓ ${t('workbench.monitor.newOutput')}` : `↓ ${t('workbench.monitor.latest')}`;
            },
        });
        body.append(this.latest);
        this.element.append(header, this.older, body);
        return output;
    }

    private populateMeta() {
        const items: HTMLElement[] = [];
        if (this.session.projectName) {
            const project = document.createElement('span');
            project.className = 'session-monitor__project';
            project.textContent = this.session.projectName;
            items.push(project);
        }
        if (this.session.harnessLabel) {
            const source = document.createElement('span');
            source.className = 'session-monitor__source';
            source.textContent = this.session.harnessLabel;
            items.push(source);
        }
        this.time.className = 'session-monitor__time';
        this.time.hidden = true;
        items.push(this.time);
        this.meta.append(...items);
        this.meta.hidden = !this.session.projectName && !this.session.harnessLabel;
    }

    private setTimestamp(at?: number) {
        if (!at || at <= 0) return;
        const formatted = workbenchTimestamp(new Date(at));
        this.time.textContent = formatted.text;
        this.time.title = formatted.title;
        this.time.hidden = false;
        this.meta.hidden = false;
    }

    private applyPhase(phase: MonitorCardPhase, label: string, tooltip = label) {
        this._phase = phase;
        const group = monitorPhaseGroup(phase);
        this.element.dataset.phase = phase;
        this.element.dataset.group = group;
        this.element.dataset.attention = isAttentionPhase(phase) ? 'true' : 'false';
        this.status.dataset.phase = phase;
        this.status.title = tooltip;
        this.statusDot.textContent = monitorPhaseGlyph(phase);
        this.statusText.textContent = label;
        this.handleAction.hidden = group !== 'attention' && phase !== 'failed';
        this.retryAction.hidden = phase !== 'error';
    }

    private flash() {
        delete this.element.dataset.updated;
        void this.element.offsetWidth;
        this.element.dataset.updated = 'true';
    }

    private render() {
        this.older.hidden = !this.before;
        this.output.update(this.entries);
    }

    private async loadOlder() {
        if (this.paging || !this.before || !this.callbacks.active()) return;
        this.paging = this.older.disabled = true;
        const {before, _branch: branch} = this;
        try {
            const [result] = await this.read([{sessionId: this.session.sessionId, before, branch}]);
            if (!this.callbacks.active() || this.before !== before || this._branch !== branch || !result) return;
            if ('code' in result) {this.fail(result); return;}
            this.entries = [...result.page.output, ...this.entries];
            this.before = result.page.before;
            this.render();
        } catch (error) {if (this.callbacks.active()) this.fail(error);}
        finally {this.paging = this.older.disabled = false;}
    }
}

export function mountSessionMonitor(list: HTMLElement, sessions: MonitoredSession[], read: Read, open: (path: string) => Promise<void>,
    visible: () => boolean, observe: Observe, options: SessionMonitorOptions = {}): () => void {
    const monitor = new SessionMonitor(list, sessions, read, open, visible, observe, options);
    return () => monitor.dispose();
}

class SessionMonitor {
    private readonly panel = document.createElement('section');
    private readonly grid = document.createElement('div');
    private readonly emptyNotice = document.createElement('p');
    private readonly composerDock = document.createElement('footer');
    private readonly composerTargetStatus = document.createElement('span');
    private readonly composerTargetName = document.createElement('strong');
    private readonly composerHost = document.createElement('div');
    private readonly filterButtons = new Map<'all' | MonitorFilterGroup, HTMLButtonElement>();
    private readonly sortButton: HTMLButtonElement;
    private readonly densityButton: HTMLButtonElement;
    private readonly cards: Map<string, MonitorCard>;
    private readonly dirty: Set<string>;
    private readonly drafts = new Map<string, string>();
    private readonly pendingOps = new Map<string, {text: string; operationId: string}>();
    private readonly visibility: MutationObserver;
    private readonly intersection?: IntersectionObserver;
    private readonly inView = new Set<string>();
    private readonly stop: () => void;
    private readonly recovery: ReturnType<typeof setInterval>;
    private composer?: ComposerInputHandle;
    private selectedId?: string;
    private filter: 'all' | MonitorFilterGroup = 'all';
    private attentionFirst = false;
    private dense = false;
    private closed = false;
    private running = false;
    private timer?: ReturnType<typeof setTimeout>;
    private liveTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly list: HTMLElement, sessions: MonitoredSession[], private readonly read: Read,
        private readonly openSession: (path: string) => Promise<void>, private readonly visible: () => boolean, observe: Observe,
        private readonly options: SessionMonitorOptions) {
        this.attentionFirst = !!options.initialAttentionFirst;
        this.dense = !!options.initialDense;
        this.sortButton = button(t(options.recentOverview ? 'workbench.monitor.sortBlocked' : 'workbench.monitor.sortAttention'), () => this.toggleAttentionSort(), 'session-monitor__tool');
        this.sortButton.dataset.action = 'sort-attention';
        this.sortButton.setAttribute('aria-pressed', String(this.attentionFirst));
        this.densityButton = button(t('workbench.monitor.denseLayout'), () => this.toggleDensity(), 'session-monitor__tool');
        this.densityButton.dataset.action = 'density';
        this.densityButton.setAttribute('aria-pressed', String(this.dense));
        const selectable = !!options.send;
        this.cards = new Map(sessions.map(session => [session.sessionId, new MonitorCard(session, read, {
            visits: options.visits, open: () => openSession(session.path),
            select: () => this.selectCard(session.sessionId),
            retry: () => this.retryCard(session.sessionId),
            dismiss: () => this.dismissCard(session.sessionId),
            active: this.active,
            onStateChange: () => this.syncPresentation(),
            selectable,
        })]));
        this.dirty = new Set(this.cards.keys());
        this.mount();
        this.syncPresentation();
        this.stop = observe(id => this.invalidate(id));
        this.intersection = this.observeCards();
        this.recovery = setInterval(this.reconcile, 15_000);
        this.visibility = new MutationObserver(this.reconcile);
        this.visibility.observe(list.closest('.workbench-tabs__panel') ?? this.panel, {attributes: true, attributeFilter: ['hidden']});
        document.addEventListener('visibilitychange', this.reconcile);
        this.schedule(0);
    }

    private mount() {
        this.panel.className = 'session-monitor';
        this.panel.dataset.density = this.dense ? 'compact' : 'normal';
        const toolbar = document.createElement('header');
        toolbar.className = 'session-monitor__toolbar';
        const left = document.createElement('div');
        left.className = 'session-monitor__toolbar-left';
        const heading = document.createElement('h2');
        heading.className = 'session-monitor__heading';
        heading.textContent = t('workbench.monitor.heading');
        left.append(heading, this.buildSummaryBar());
        toolbar.append(left, this.buildActions());

        this.emptyNotice.className = 'session-monitor__empty';
        this.emptyNotice.textContent = t('workbench.monitor.noMatches');
        this.emptyNotice.hidden = true;

        this.grid.className = 'session-monitor__grid';
        this.grid.append(...Array.from(this.cards.values(), card => card.element));
        this.buildComposerDock();
        this.panel.append(toolbar, this.emptyNotice, this.grid, this.composerDock);
        this.list.after(this.panel);
        this.list.hidden = true;
        heading.tabIndex = -1;
        heading.focus();
    }

    private buildComposerDock() {
        this.composerDock.className = 'session-monitor__composer';
        this.composerDock.hidden = true;
        const bar = document.createElement('div');
        bar.className = 'session-monitor__composer-bar';
        const info = document.createElement('div');
        info.className = 'session-monitor__composer-target';
        this.composerTargetStatus.className = 'session-monitor__status-dot';
        this.composerTargetStatus.setAttribute('aria-hidden', 'true');
        const prefix = document.createElement('span');
        prefix.className = 'session-monitor__composer-prefix';
        prefix.textContent = t('workbench.monitor.inputTarget');
        this.composerTargetName.className = 'session-monitor__composer-name';
        info.append(this.composerTargetStatus, prefix, this.composerTargetName);

        const actions = document.createElement('div');
        actions.className = 'session-monitor__composer-actions';
        const openFull = button(t('workbench.monitor.openSession'), () => {
            const card = this.selectedId ? this.cards.get(this.selectedId) : undefined;
            if (card) void this.openSession(card.session.path).catch(error => card.fail(error));
        }, 'session-monitor__composer-link');
        const closeDock = button(ACTION_ICONS.close, () => this.clearSelection(), 'session-monitor__composer-close');
        closeDock.title = t('workbench.monitor.closeInput');
        closeDock.setAttribute('aria-label', t('workbench.monitor.closeInput'));
        actions.append(openFull, closeDock);

        bar.append(info, actions);
        this.composerHost.className = 'session-monitor__composer-host';
        this.composerDock.append(bar, this.composerHost);
    }

    private ensureComposer(): ComposerInputHandle {
        if (!this.composer) {
            this.composer = createChatComposerInput(this.composerHost, {
                locale: getLocale(),
                onDraftChange: text => {if (this.selectedId) this.drafts.set(this.selectedId, text);},
                onSubmit: text => this.submitSelected(text),
            });
        }
        return this.composer;
    }

    private selectCard(sessionId: string) {
        if (!this.options.send || !this.cards.has(sessionId)) return;
        for (const [id, card] of this.cards) card.setSelected(id === sessionId);
        this.selectedId = sessionId;
        const card = this.cards.get(sessionId)!;
        const composer = this.ensureComposer();
        this.syncComposerTarget(card);
        this.composerDock.hidden = false;
        composer.setTarget({
            placeholder: t('workbench.monitor.inputPlaceholder', {title: card.displayTitle}),
            draft: this.drafts.get(sessionId) ?? '',
        });
        composer.focus();
    }

    private clearSelection() {
        for (const card of this.cards.values()) card.setSelected(false);
        this.selectedId = undefined;
        this.composerDock.hidden = true;
    }

    private syncComposerTarget(card: MonitorCard) {
        this.composerTargetStatus.dataset.phase = card.phase;
        this.composerTargetStatus.textContent = monitorPhaseGlyph(card.phase);
        const suffix = [card.session.projectName, card.session.harnessLabel].filter(Boolean).join(' · ');
        this.composerTargetName.textContent = suffix ? `${card.displayTitle} (${suffix})` : card.displayTitle;
    }

    private async submitSelected(text: string): Promise<void> {
        const sessionId = this.selectedId;
        const card = sessionId ? this.cards.get(sessionId) : undefined;
        if (!sessionId || !card || !this.options.send) return;
        const existing = this.pendingOps.get(sessionId);
        const operationId = existing?.text === text ? existing.operationId : randomUUID();
        this.pendingOps.set(sessionId, {text, operationId});
        await this.options.send({sessionId, path: card.session.path, branch: card.branch}, text, operationId);
        this.pendingOps.delete(sessionId);
        this.drafts.delete(sessionId);
        if (!this.closed && this.cards.has(sessionId)) {
            this.dirty.add(sessionId);
            this.inView.add(sessionId);
            this.schedule(0);
        }
    }

    private buildActions() {
        const actions = document.createElement('div');
        actions.className = 'session-monitor__toolbar-actions';
        const refresh = button(t('workbench.monitor.refresh'), () => this.reconcile(), 'session-monitor__tool');
        refresh.dataset.action = 'refresh';
        refresh.title = t('workbench.monitor.refresh');
        refresh.innerHTML = `${FILE_BROWSER_ICONS.refresh}<span>${t('workbench.monitor.refresh')}</span>`;
        actions.append(this.sortButton, this.densityButton, refresh);
        if (this.options.onBack) {
            const back = button(t('workbench.monitor.backToPicker'), () => {
                const onBack = this.options.onBack;
                this.dispose();
                onBack?.();
            }, 'session-monitor__tool');
            back.dataset.action = 'back';
            actions.append(back);
        }
        const close = button(ACTION_ICONS.close, () => {
            const onClose = this.options.onClose;
            this.dispose();
            onClose?.();
        }, 'session-monitor__tool session-monitor__tool--icon');
        close.dataset.action = 'close';
        close.title = t('action.close');
        close.setAttribute('aria-label', t('action.close'));
        actions.append(close);
        return actions;
    }

    private buildSummaryBar() {
        const bar = document.createElement('div');
        bar.className = 'session-monitor__summary';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', t('workbench.monitor.heading'));
        for (const key of FILTER_KEYS) {
            const control = button('', () => this.setFilter(key), 'session-monitor__filter');
            control.dataset.filter = key;
            control.setAttribute('aria-pressed', key === this.filter ? 'true' : 'false');
            this.filterButtons.set(key, control);
            bar.append(control);
        }
        return bar;
    }

    private setFilter(next: 'all' | MonitorFilterGroup) {
        this.filter = this.filter === next && next !== 'all' ? 'all' : next;
        this.syncPresentation();
        this.schedule(0);
    }

    private toggleAttentionSort() {
        this.attentionFirst = !this.attentionFirst;
        this.sortButton.setAttribute('aria-pressed', String(this.attentionFirst));
        this.options.onPreferencesChange?.({dense: this.dense, attentionFirst: this.attentionFirst});
        this.syncPresentation();
    }

    private toggleDensity() {
        this.dense = !this.dense;
        this.panel.dataset.density = this.dense ? 'compact' : 'normal';
        this.densityButton.setAttribute('aria-pressed', String(this.dense));
        this.options.onPreferencesChange?.({dense: this.dense, attentionFirst: this.attentionFirst});
    }

    private retryCard(sessionId: string) {
        if (!this.cards.has(sessionId)) return;
        this.dirty.add(sessionId);
        this.inView.add(sessionId);
        this.schedule(0);
    }

    private dismissCard(sessionId: string) {
        const card = this.cards.get(sessionId);
        if (!card) return;
        const allowEmpty = !!this.options.onSessionsChange || !!this.options.onBack;
        if (!allowEmpty && this.cards.size <= 1) return;
        this.intersection?.unobserve?.(card.element);
        card.dispose();
        card.element.remove();
        this.cards.delete(sessionId);
        this.dirty.delete(sessionId);
        this.inView.delete(sessionId);
        this.drafts.delete(sessionId);
        this.pendingOps.delete(sessionId);
        if (this.selectedId === sessionId) this.clearSelection();
        this.options.onSessionsChange?.(Array.from(this.cards.values(), item => item.session));
        if (this.cards.size === 0) {
            const onBack = this.options.onBack;
            this.dispose();
            onBack?.();
            return;
        }
        this.syncPresentation();
    }

    private sortCards() {
        const cards = [...this.cards.values()];
        if (!this.options.recentOverview) {
            for (const card of cards) card.element.style.order = this.attentionFirst ? String(monitorPhasePriority(card.phase)) : '';
            return;
        }
        const key = (card: MonitorCard) => ({phase: card.phase, activityAt: card.session.activityAt, path: card.session.path});
        cards.sort((a, b) => compareRecentSessions(key(a), key(b), this.attentionFirst));
        cards.forEach((card, index) => {card.element.style.order = String(index);});
    }

    private syncPresentation() {
        this.sortCards();
        const counts: Record<'all' | MonitorFilterGroup, number> = {all: this.cards.size, attention: 0, running: 0, failed: 0, completed: 0, idle: 0};
        let shown = 0;
        const canDismiss = this.cards.size > 1 || !!this.options.onSessionsChange || !!this.options.onBack;
        for (const card of this.cards.values()) {
            const group = monitorPhaseGroup(card.phase);
            counts[group]++;
            const match = this.filter === 'all' || group === this.filter;
            card.element.hidden = !match;
            card.setDismissible(canDismiss);
            if (match) shown++;
        }
        this.grid.dataset.count = shown <= 2 ? String(Math.max(shown, 1)) : 'many';
        this.emptyNotice.hidden = shown > 0;
        for (const key of FILTER_KEYS) {
            const control = this.filterButtons.get(key)!;
            const label = key === 'all' ? t('workbench.monitor.filterAll')
                : key === 'attention' ? t('workbench.monitor.filterAttention') : t(`workbench.monitor.${key}`);
            control.textContent = `${label} ${counts[key]}`;
            control.hidden = key !== 'all' && counts[key] === 0 && this.filter !== key;
            control.setAttribute('aria-pressed', String(this.filter === key));
        }
        if (this.selectedId) {
            const selected = this.cards.get(this.selectedId);
            if (selected) this.syncComposerTarget(selected);
        }
        this.syncLiveRefresh();
    }

    private isLiveCard(card: MonitorCard): boolean {
        return card.phase === 'running' || (card.phase !== 'loading' && card.phase !== 'error' && isActiveMonitorPhase(card.phase) && card.phase !== 'failed');
    }

    private visibleLiveIds(): string[] {
        return Array.from(this.inView).filter(id => {
            const card = this.cards.get(id);
            return !!card && !card.element.hidden && this.isLiveCard(card);
        });
    }

    private syncLiveRefresh() {
        const ids = this.active() ? this.visibleLiveIds() : [];
        if (!ids.length) {
            if (this.liveTimer !== undefined) {clearTimeout(this.liveTimer); this.liveTimer = undefined;}
            return;
        }
        if (this.liveTimer !== undefined) return;
        this.liveTimer = setTimeout(() => {
            this.liveTimer = undefined;
            if (!this.active()) return;
            for (const id of this.visibleLiveIds()) this.dirty.add(id);
            this.schedule(0);
            this.syncLiveRefresh();
        }, 2_500);
    }

    private observeCards(): IntersectionObserver | undefined {
        if (typeof IntersectionObserver !== 'function') {
            for (const id of this.cards.keys()) this.inView.add(id);
            return;
        }
        const ids = new Map<Element, string>(Array.from(this.cards, ([id, card]) => [card.element, id]));
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const id = ids.get(entry.target);
                if (!id || !this.cards.has(id)) continue;
                if (entry.isIntersecting) {
                    this.inView.add(id);
                    this.dirty.add(id);
                } else this.inView.delete(id);
            }
            this.schedule(0);
            this.syncLiveRefresh();
        });
        for (const element of ids.keys()) observer.observe(element);
        return observer;
    }

    private hasVisibleWork() {
        return Array.from(this.inView).some(id => this.dirty.has(id) && !this.cards.get(id)?.element.hidden);
    }

    private readonly active = () => !this.closed && this.visible() && document.visibilityState !== 'hidden';

    private schedule(delay = 250) {
        if (!this.active() || !this.hasVisibleWork() || this.timer !== undefined || this.running) return;
        this.timer = setTimeout(() => {this.timer = undefined; void this.refresh();}, delay);
    }

    private async refresh() {
        if (!this.active()) return;
        const interests = Array.from(this.dirty).filter(id => this.inView.has(id) && !this.cards.get(id)?.element.hidden)
            .slice(0, sessionMonitorBatchSize).map(sessionId => ({sessionId}));
        if (!interests.length) return;
        for (const {sessionId} of interests) this.dirty.delete(sessionId);
        this.running = true;
        const operationId = randomUUID(), started = performance.now();
        try {
            const results = await this.read(interests);
            if (this.active()) for (const result of results) this.apply(result);
            else if (!this.closed) for (const {sessionId} of interests) this.dirty.add(sessionId);
            const failed = results.filter(result => 'code' in result).length;
            log.debug('session-monitor.refresh', {operationId, stage: 'latest', result: failed ? 'partial' : 'success', count: results.length,
                failed, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (this.active()) for (const {sessionId} of interests) this.cards.get(sessionId)?.fail(error);
            log.warn('session-monitor.refresh', {operationId, stage: 'latest', result: 'failure', code: logCode(error),
                durationMs: Math.round(performance.now() - started)});
        } finally {
            this.running = false;
            this.schedule();
        }
    }

    private apply(result: SessionMonitorResult) {
        const card = this.cards.get(result.sessionId);
        if ('page' in result) card?.update(result.page);
        else card?.fail(result);
    }

    private invalidate(sessionId?: string) {
        if (sessionId === undefined) {
            for (const id of this.cards.keys()) this.dirty.add(id);
        } else if (this.cards.has(sessionId)) {
            this.dirty.add(sessionId);
        } else {
            const suffix = '/' + encodeURIComponent(sessionId);
            for (const [id, card] of this.cards) {
                if (id.endsWith(suffix) || card.session.path.endsWith(suffix)) this.dirty.add(id);
            }
        }
        this.schedule();
    }

    private readonly reconcile = () => {
        this.syncLiveRefresh();
        if (!this.active()) return;
        for (const id of this.cards.keys()) this.dirty.add(id);
        this.schedule(0);
    };

    dispose() {
        if (this.closed) return;
        this.closed = true;
        if (this.timer !== undefined) clearTimeout(this.timer);
        if (this.liveTimer !== undefined) clearTimeout(this.liveTimer);
        clearInterval(this.recovery);
        this.visibility.disconnect();
        this.intersection?.disconnect();
        this.stop();
        document.removeEventListener('visibilitychange', this.reconcile);
        this.composer?.destroy();
        for (const card of this.cards.values()) card.dispose();
        this.panel.remove();
        this.list.hidden = false;
        if (this.visible()) this.list.querySelector<HTMLButtonElement>('[data-action="bulk-monitor"]')?.focus();
    }
}
