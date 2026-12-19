import '../styles/calendar.css';
import {CalendarSources} from './sidebar';
import {createInputSurface, type InputSurface, voiceOptions} from '@nestos/ui-common-adapter';
import type {CalendarSnapshot} from '@nestos/app-contracts/services';
import {copyText} from '@nestos/ui-common';
import {dateKey, matchesCalendarQuery, onDay, parseDateKey, shiftDate, type CalendarEvent, type CalendarViewMode} from './model';
import {calendarSidebar, label, renderCalendarMain} from './view';
import {ensureLocaleDomain,t} from '@nestos/common';
import {afterPaint} from '../lifecycle/after-paint';
import type {PageHost} from '../workspaces/page-entry';
import {createPageWindows} from '../workspaces/page-windows';
import {createCalendarAiHandler, buildCalendarAiRequest, type CalendarAiAction, type CalendarAiHandler} from './ai';

export {createCalendarAiHandler, type CalendarAiAction, type CalendarAiHandler, type CalendarAiRequest} from './ai';

export async function createPage(host: PageHost) {
    await ensureLocaleDomain('calendar');
    const {sidebar, editor, windows, initialResource, selected, services, backend, navigate} = host;
    const view = host.initialCalendar ?? await backend.calendarView();
    host.own(() => view.dispose());
    let initial: CalendarSnapshot | undefined = view.initial;
    const read = async () => {
        const ready = initial;
        initial = undefined;
        return ready ?? view.readCalendar();
    };
    const askAI = createCalendarAiHandler(services, backend, host.prepareChatSubmission, navigate);
    const module = createPageWindows({
        sidebar, editor, windows, initialResource, selected, title: t('calendar.title'),
        titleFor: path => [t('calendar.title'), path.split('/')[1]].filter(Boolean).join(' · '),
        create: page => new CalendarWorkbench({...page, read, showNavigationTitle: false, askAI,
            scanners: () => navigate({target: 'twin', resourceId: '/sources'}),
        }),
    });
    const cancel = afterPaint(() => host.own(view.onCalendarChange(() => module.workbench.invalidateFromEvents?.())));
    host.own(cancel);
    return module;
}

interface Options {
    read(): Promise<CalendarSnapshot>;
    sidebar: HTMLElement; editor: HTMLElement;
    selected(path: string): void; scanners(): Promise<void>;
    askAI?: CalendarAiHandler;
    showNavigationTitle?: boolean;
}

const VALID_VIEWS = new Set<CalendarViewMode>(['month', 'week', 'day', 'agenda']);

export class CalendarWorkbench {
    private readonly abort = new AbortController();
    private readonly sources=new CalendarSources();
    private readonly disabled = new Set<string>();
    private snapshot: CalendarSnapshot = {events: [], sources: [], warnings: []};
    private month = new Date();
    private miniMonth = new Date();
    private selected = dateKey(new Date());
    private viewMode: CalendarViewMode = 'month';
    private detail?: CalendarEvent;
    private query = '';
    private aiOpen = false;
    private aiBusy = false;
    private aiError?: string;
    private aiPrompt = '';
    private copiedLocation = false;
    private copyTimer?: ReturnType<typeof setTimeout>;
    private visible = true;
    private dirty = false;
    private loading?: Promise<void>;

    constructor(private readonly options: Options) {}

    async start(): Promise<void> {
        const {sidebar, editor} = this.options, signal = this.abort.signal;
        signal.addEventListener('abort',()=>this.sources.destroy(),{once:true});
        sidebar.classList.add('calendar__sidebar');
        editor.classList.add('calendar');
        editor.innerHTML = '<p class="calendar__status" role="status"></p><p class="calendar__alert" role="alert"></p><div class="calendar__shell" data-calendar-content></div>';
        this.bindEvents(sidebar, editor, signal);
        await this.refresh();
    }

    async openResource(path: string): Promise<void> {
        const [, day, key] = path.split('/');
        if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))) {
            this.selected = day;
            this.month = parseDateKey(day);
            this.miniMonth = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
        }
        this.detail = this.snapshot.events.find(event => event.key === (key ? decodeURIComponent(key) : ''));
        this.renderSidebar();
        this.renderMain();
    }

    getActiveResourceId(): string {return '/' + this.selected + (this.detail ? '/' + encodeURIComponent(this.detail.key) : '');}

    captureRecovery(): unknown {return {disabled: [...this.disabled], query: this.query, viewMode: this.viewMode};}

    restoreRecovery(value: unknown): void {
        const state = value as {disabled?: string[]; query?: string; viewMode?: CalendarViewMode} | null;
        this.disabled.clear();
        for (const id of state?.disabled ?? []) this.disabled.add(id);
        this.query = state?.query ?? '';
        if (state?.viewMode && VALID_VIEWS.has(state.viewMode)) this.viewMode = state.viewMode;
        this.renderSidebar();
        this.renderMain();
    }

    suspendForRecovery(): void {
        if (this.copyTimer) clearTimeout(this.copyTimer);
        this.abort.abort();
    }

    async destroy(): Promise<void> {this.suspendForRecovery();}

    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) this.voice?.reset();
        if (visible && this.dirty) void this.refresh();
    }

    invalidateFromEvents(): void {this.dirty = true; if (this.visible) void this.refresh();}

    private bindEvents(sidebar: HTMLElement, editor: HTMLElement, signal: AbortSignal): void {
        editor.addEventListener('click', event => {void this.handleEditorClick(event);}, {signal});
        editor.addEventListener('submit', event => {void this.handleAiSubmit(event);}, {signal});
        editor.addEventListener('input', event => {
            const input = event.target as HTMLElement;
            if (input instanceof HTMLInputElement && input.matches('[data-calendar-ai-input]')) this.aiPrompt = input.value;
        }, {signal});
        sidebar.addEventListener('click', event => {void this.handleSidebarClick(event);}, {signal});
        sidebar.addEventListener('change', event => this.handleSourceToggle(event), {signal});
        sidebar.addEventListener('input', event => this.handleSearchInput(event), {signal});
        window.addEventListener('keydown', event => this.handleKeydown(event), {signal});
    }

    private refresh(): Promise<void> {
        if (this.abort.signal.aborted) return Promise.resolve();
        return this.loading ??= this.load().finally(() => {
            this.loading = undefined;
            if (this.dirty && this.visible && !this.abort.signal.aborted) void this.refresh();
        });
    }

    private async load(): Promise<void> {
        this.dirty = false;
        try {
            const snapshot = await this.options.read();
            if (this.abort.signal.aborted) return;
            this.snapshot = snapshot;
            this.detail = snapshot.events.find(event => event.key === this.detail?.key);
            this.options.editor.querySelector('[role=alert]')!.textContent = snapshot.warnings.length
                ? label('partial', {count: snapshot.warnings.length}) + ' · ' + [...new Set(snapshot.warnings)].join(', ') : '';
            this.renderSidebar();
            this.renderMain();
        } catch (error) {
            if (this.abort.signal.aborted) return;
            this.options.editor.querySelector('[role=alert]')!.textContent = label('loadFailed') + ' · ' + (error as Error).message;
            this.renderSidebar();
            this.renderMain();
        }
    }

    private visibleEvents(): CalendarEvent[] {
        return this.snapshot.events.filter(event => !this.disabled.has(event.sourceId));
    }

    private filteredEvents(): CalendarEvent[] {
        return this.visibleEvents().filter(event => matchesCalendarQuery(event, this.query));
    }

    private renderSidebar(): void {
        if (this.abort.signal.aborted) return;
        const active = document.activeElement;
        const preserveSearch = active instanceof HTMLInputElement && active.matches('[data-calendar-search]');
        const selectionStart = preserveSearch ? active.selectionStart : null;
        calendarSidebar(this.options.sidebar,{
            sources: this.snapshot.sources, disabled: this.disabled, events: this.snapshot.events,
            visibleEvents: this.visibleEvents(), selected: this.selected, miniMonth: this.miniMonth,
            query: this.query, showTitle: this.options.showNavigationTitle,
        },this.sources);
        const search = this.options.sidebar.querySelector<HTMLInputElement>('[data-calendar-search]');
        if (search) {
            search.value = this.query;
            if (preserveSearch) {search.focus(); if (selectionStart !== null) search.setSelectionRange(selectionStart, selectionStart);}
        }
    }

    private voice?: InputSurface;

    private renderMain(scrollTimeline = false): void {
        if (this.abort.signal.aborted) return;
        const events = this.filteredEvents();
        const host = this.options.editor.querySelector('[data-calendar-content]')!;
        const prevScroll = host.querySelector<HTMLElement>('[data-calendar-scroll]')?.scrollTop;
        this.voice?.destroy();
        host.innerHTML = renderCalendarMain({
            viewMode: this.viewMode, month: this.month, selected: this.selected, events,
            sources: this.snapshot.sources, detail: this.detail, query: this.query,
            aiEnabled: !!this.options.askAI, aiOpen: this.aiOpen, aiBusy: this.aiBusy,
            aiError: this.aiError, aiPrompt: this.aiPrompt, copiedLocation: this.copiedLocation,
        });
        const prompt = host.querySelector<HTMLInputElement>('[data-calendar-ai-input]');
        if (prompt && !prompt.disabled) this.voice = createInputSurface(prompt, {features: {voiceInput: true}, voice: voiceOptions(), signal: this.abort.signal});
        const scroller = host.querySelector<HTMLElement>('[data-calendar-scroll]');
        if (scroller) scroller.scrollTop = !scrollTimeline && prevScroll !== undefined ? prevScroll : 8 * 56;
        this.options.selected(this.getActiveResourceId());
    }

    private handleSourceToggle(event: Event): void {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-calendar-source')) return;
        const id = input.dataset.calendarSource!;
        if (input.checked) this.disabled.delete(id); else this.disabled.add(id);
        if (this.detail && this.disabled.has(this.detail.sourceId)) this.detail = undefined;
        this.renderSidebar();
        this.renderMain();
    }

    private handleSearchInput(event: Event): void {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || !input.matches('[data-calendar-search]')) return;
        this.query = input.value;
        this.renderMain();
    }

    private async handleSidebarClick(event: Event): Promise<void> {
        const button = (event.target as Element).closest<HTMLButtonElement>('button');
        if (!button) return;
        const {calendarAction: action, calendarDay: day, calendarEvent: key} = button.dataset;
        if (action === 'scanners') {await this.options.scanners(); return;}
        if (action === 'clear-search') {this.query = ''; this.renderSidebar(); this.renderMain(); return;}
        if (action === 'mini-prev' || action === 'mini-next') {
            this.miniMonth = new Date(this.miniMonth.getFullYear(), this.miniMonth.getMonth() + (action === 'mini-next' ? 1 : -1), 1);
            this.renderSidebar(); return;
        }
        if (action === 'sources-all' || action === 'sources-none') {
            this.disabled.clear();
            if (action === 'sources-none') for (const source of this.snapshot.sources) this.disabled.add(source.id);
            if (this.detail && this.disabled.has(this.detail.sourceId)) this.detail = undefined;
            this.renderSidebar(); this.renderMain(); return;
        }
        if (day) this.selectDay(day);
        if (key) this.selectEvent(key);
    }

    private async handleEditorClick(event: Event): Promise<void> {
        const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
        if (!target) return;
        const {calendarAction: action, calendarDay: day, calendarEvent: key, calendarView: view, calendarAi: ai} = target.dataset;
        if (ai) {await this.runAiAction(ai as CalendarAiAction); return;}
        if (view && VALID_VIEWS.has(view as CalendarViewMode)) {
            this.viewMode = view as CalendarViewMode; this.renderMain(true); return;
        }
        if (action === 'refresh') {await this.refresh(); return;}
        if (action === 'toggle-ai') {this.aiOpen = !this.aiOpen; this.aiError = undefined; this.renderMain(); return;}
        if (action === 'clear-search') {this.query = ''; this.renderSidebar(); this.renderMain(); return;}
        if (action === 'copy-location' && this.detail?.location) {await this.copyEventLocation(this.detail.location); return;}
        if (action === 'close') {this.detail = undefined; this.renderMain(); return;}
        if (action === 'today') {this.jumpToday(); return;}
        if (action === 'previous' || action === 'next') {this.stepPeriod(action === 'next' ? 1 : -1); return;}
        if (day) this.selectDay(day);
        if (key) this.selectEvent(key);
    }

    private async handleAiSubmit(event: Event): Promise<void> {
        const form = (event.target as Element).closest('[data-calendar-ai-form]');
        if (!form) return;
        event.preventDefault();
        const input = form.querySelector<HTMLInputElement>('[data-calendar-ai-input]');
        const question = (input?.value ?? this.aiPrompt).trim();
        if (!question) return;
        this.aiPrompt = question;
        await this.runAiAction('ask', question);
    }

    private async runAiAction(action: CalendarAiAction, question?: string): Promise<void> {
        if (!this.options.askAI || this.aiBusy) return;
        const request = buildCalendarAiRequest(action, {
            selectedDay: this.selected, events: this.filteredEvents(), detail: this.detail, question,
        });
        this.aiBusy = true;
        this.aiError = undefined;
        this.renderMain();
        try {
            await this.options.askAI(request, this.abort.signal);
            if (!this.abort.signal.aborted && action === 'ask') this.aiPrompt = '';
        } catch (error) {
            if (!this.abort.signal.aborted) {
                const code = (error as {code?: string})?.code ?? 'CALENDAR_AI_FAILED';
                this.aiOpen = true;
                this.aiError = label('ai.failed', {code});
            }
        } finally {
            this.aiBusy = false;
            if (!this.abort.signal.aborted) this.renderMain();
        }
    }

    private async copyEventLocation(location: string): Promise<void> {
        await copyText(location).catch(() => {});
        this.copiedLocation = true;
        this.renderMain();
        if (this.copyTimer) clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => {this.copiedLocation = false; this.renderMain();}, 1600);
    }

    private jumpToday(): void {
        const now = new Date();
        this.selected = dateKey(now);
        this.month = now;
        this.miniMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        this.detail = undefined;
        this.renderSidebar();
        this.renderMain(true);
    }

    private stepPeriod(direction: 1 | -1): void {
        if (this.viewMode === 'week') this.selected = shiftDate(this.selected, direction * 7);
        else if (this.viewMode === 'day') this.selected = shiftDate(this.selected, direction);
        else {
            const nextMonth = new Date(this.month.getFullYear(), this.month.getMonth() + direction, 1);
            this.selected = dateKey(nextMonth);
        }
        this.month = parseDateKey(this.selected);
        this.miniMonth = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
        this.detail = undefined;
        this.renderSidebar();
        this.renderMain();
    }

    private selectDay(day: string): void {
        this.selected = day;
        this.month = parseDateKey(day);
        this.miniMonth = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
        this.detail = undefined;
        this.renderSidebar();
        this.renderMain();
    }

    private selectEvent(key: string): void {
        const found = this.snapshot.events.find(item => item.key === key);
        if (!found) return;
        this.detail = found;
        if (!onDay(found, this.selected)) {
            const eventDay = found.allDay ? found.start : dateKey(new Date(found.start));
            if (eventDay && /^\d{4}-\d{2}-\d{2}$/.test(eventDay)) {
                this.selected = eventDay;
                this.month = parseDateKey(eventDay);
                this.miniMonth = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
            }
        }
        this.renderSidebar();
        this.renderMain();
    }

    private handleKeydown(event: KeyboardEvent): void {
        if (!this.visible || event.metaKey || event.ctrlKey || event.altKey) return;
        const target = event.target as HTMLElement | null;
        if (target && (target.matches('input,textarea,select') || target.isContentEditable)) return;
        const key = event.key.toLowerCase();
        if (key === 'escape' && this.detail) {this.detail = undefined; this.renderMain();}
        else if (key === 't') this.jumpToday();
        else if (key === 'm') {this.viewMode = 'month'; this.renderMain();}
        else if (key === 'w') {this.viewMode = 'week'; this.renderMain(true);}
        else if (key === 'd') {this.viewMode = 'day'; this.renderMain(true);}
        else if (key === 'a') {this.viewMode = 'agenda'; this.renderMain();}
    }
}
