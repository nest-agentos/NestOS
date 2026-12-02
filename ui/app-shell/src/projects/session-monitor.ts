import {sessionMonitorBatchSize} from '@nestos/app-contracts';
import type {SessionMonitorInterest, SessionMonitorPage, SessionMonitorResult} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {createOutputView} from '@nestos/llm-ui-adapter/independent';

type Read = (interests: SessionMonitorInterest[]) => Promise<SessionMonitorResult[]>;
type Session = {sessionId: string; path: string; title: string};
const log = createModuleLogger('session-monitor');

function button(label: string, run: () => void) {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.onclick = run;
    return control;
}

class MonitorCard {
    readonly element = document.createElement('section');
    private readonly status = document.createElement('span');
    private readonly title: HTMLButtonElement;
    private readonly older: HTMLButtonElement;
    private readonly output;
    private branch?: string;
    private before?: string;
    private entries: SessionMonitorPage['output'] = [];
    private paging = false;
    constructor(readonly session: Session, private readonly read: Read, open: () => Promise<void>, private readonly active: () => boolean) {
        this.element.className = 'session-monitor__card';
        this.title = button(session.title, () => {void open().catch(error => this.fail(error));});
        const header = document.createElement('header');
        header.append(this.title, this.status);
        this.element.append(header);
        this.older = button(t('workbench.monitor.older'), () => {void this.loadOlder();});
        this.older.hidden = true;
        this.element.append(this.older);
        this.output = createOutputView(this.element, session.title);
        this.element.append(button(t('workbench.monitor.latest'), () => this.output.scrollToEnd()));
        this.status.textContent = t('workbench.monitor.loading');
    }
    update(page: SessionMonitorPage) {
        const first = this.entries.findIndex(row => page.output.some(item => item.id === row.id));
        if (this.branch !== page.branch || first < 0) {
            this.before = page.before;
            this.entries = page.output;
        } else {
            this.entries = [...this.entries.slice(0, first), ...page.output];
        }
        this.branch = page.branch;
        this.title.textContent = page.title;
        this.status.textContent = t(`workbench.monitor.${page.phase}`);
        this.render();
    }
    fail(error: unknown) {
        const code = logCode(error);
        if (code === 'ENOENT' || code === 'EACCES') {
            this.before = undefined;
            this.entries = [];
            this.render();
        }
        this.status.textContent = t('workbench.monitor.failedRead', {code});
    }
    private render() {
        this.older.hidden = !this.before;
        this.output.update(this.entries);
    }
    private async loadOlder() {
        if (this.paging || !this.before || !this.active()) return;
        this.paging = this.older.disabled = true;
        const {before, branch} = this;
        try {
            const [result] = await this.read([{sessionId: this.session.sessionId, before, branch}]);
            if (!this.active() || this.before !== before || this.branch !== branch || !result) return;
            if ('code' in result) {this.fail(result); return;}
            this.entries = [...result.page.output, ...this.entries];
            this.before = result.page.before;
            this.render();
        } catch (error) {if (this.active()) this.fail(error);}
        finally {this.paging = this.older.disabled = false;}
    }
}

type Observe = (changed: (sessionId?: string) => void) => () => void;
const logCode = (error: unknown) => {
    const raw = (error as {code?: unknown} | null)?.code;
    return typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'SESSION_MONITOR_READ_FAILED';
};

export function mountSessionMonitor(list: HTMLElement, sessions: Session[], read: Read, open: (path: string) => Promise<void>,
    visible: () => boolean, observe: Observe): () => void {
    const monitor = new SessionMonitor(list, sessions, read, open, visible, observe);
    return () => monitor.dispose();
}

class SessionMonitor {
    private readonly panel = document.createElement('section');
    private readonly cards: Map<string, MonitorCard>;
    private readonly dirty: Set<string>;
    private readonly visibility: MutationObserver;
    private readonly intersection?: IntersectionObserver;
    private readonly inView = new Set<string>();
    private readonly stop: () => void;
    private readonly recovery: ReturnType<typeof setInterval>;
    private closed = false;
    private running = false;
    private timer?: ReturnType<typeof setTimeout>;

    constructor(private readonly list: HTMLElement, sessions: Session[], private readonly read: Read, open: (path: string) => Promise<void>,
        private readonly visible: () => boolean, observe: Observe) {
        this.cards = new Map(sessions.map(session => [session.sessionId, new MonitorCard(session, read, () => open(session.path), this.active)]));
        this.dirty = new Set(this.cards.keys());
        this.mount();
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
        const toolbar = document.createElement('header'), heading = document.createElement('h2');
        heading.textContent = t('workbench.monitor.heading');
        toolbar.append(heading, button(t('action.close'), () => this.dispose()));
        const grid = document.createElement('div');
        grid.className = 'session-monitor__grid';
        grid.append(...Array.from(this.cards.values(), card => card.element));
        this.panel.append(toolbar, grid);
        this.list.after(this.panel);
        this.list.hidden = true;
        heading.tabIndex = -1;
        heading.focus();
    }
    private observeCards(): IntersectionObserver | undefined {
        if (typeof IntersectionObserver !== 'function') {
            for (const id of this.cards.keys()) this.inView.add(id);
            return;
        }
        const ids = new Map<Element, string>(Array.from(this.cards, ([id, card]) => [card.element, id]));
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const id = ids.get(entry.target)!;
                if (entry.isIntersecting) {
                    this.inView.add(id);
                    this.dirty.add(id);
                } else this.inView.delete(id);
            }
            this.schedule(0);
        });
        for (const element of ids.keys()) observer.observe(element);
        return observer;
    }
    private hasVisibleWork() {
        return Array.from(this.inView).some(id => this.dirty.has(id));
    }
    private readonly active = () => !this.closed && this.visible() && document.visibilityState !== 'hidden';

    private schedule(delay = 250) {
        if (!this.active() || !this.hasVisibleWork() || this.timer !== undefined || this.running) return;
        this.timer = setTimeout(() => {this.timer = undefined; void this.refresh();}, delay);
    }
    private async refresh() {
        if (!this.active()) return;
        const interests = Array.from(this.dirty).filter(id => this.inView.has(id))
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
        if (sessionId === undefined) for (const id of this.cards.keys()) this.dirty.add(id);
        else if (this.cards.has(sessionId)) this.dirty.add(sessionId);
        this.schedule();
    }
    private readonly reconcile = () => {
        if (!this.active()) return;
        for (const id of this.cards.keys()) this.dirty.add(id);
        this.schedule(0);
    };

    dispose() {
        if (this.closed) return;
        this.closed = true;
        if (this.timer !== undefined) clearTimeout(this.timer);
        clearInterval(this.recovery);
        this.visibility.disconnect();
        this.intersection?.disconnect();
        this.stop();
        document.removeEventListener('visibilitychange', this.reconcile);
        this.panel.remove();
        this.list.hidden = false;
        if (this.visible()) this.list.querySelector<HTMLButtonElement>('[data-action="bulk-monitor"]')?.focus();
    }
}
