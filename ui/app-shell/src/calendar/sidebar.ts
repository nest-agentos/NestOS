import {Drawer} from '@nestos/vfs-ui';
import {formatCalendarDate, formatDateTime} from '@nestos/ui-common';
import {ACTION_ICONS, CALENDAR_ICONS, CHAT_ICONS, escapeAttr, escapeHTML, getLocale} from '@nestos/common';
import {dateKey, monthDays, onDay, type CalendarEvent, type CalendarSource} from './model';
import {detectDayConflicts, findNextUp, type NextUpItem} from './insights';
import {eventColor, formatCountdown, formatDuration, label, sourceColor, timeRangeLabel} from './format';
import {weekdayNames} from './format';

const esc = escapeHTML;

export interface SidebarViewState {
    sources: CalendarSource[];
    disabled: Set<string>;
    events: CalendarEvent[];
    visibleEvents: CalendarEvent[];
    selected: string;
    miniMonth: Date;
    query: string;
    showTitle?: boolean;
}

export class CalendarSources {
    private readonly toggle=document.createElement('button');
    private readonly drawer=new Drawer({title:label('sources'),collapsible:false,scrollMode:'host',
        mountActions:container=>{container.append(this.toggle);}});
    constructor(){
        this.toggle.type='button';
        this.toggle.className='calendar__text-btn';
        this.drawer.element.classList.add('calendar__sources-section');
        this.drawer.content.classList.add('calendar__sources-list');
    }
    update(state:SidebarViewState){
        const counts=countEventsBySource(state.events);
        const all=state.sources.every(source=>!state.disabled.has(source.id));
        this.toggle.hidden=state.sources.length<=1;
        this.toggle.dataset.calendarAction=all?'sources-none':'sources-all';
        this.toggle.textContent=label(all?'sourcesNone':'sourcesAll');
        this.drawer.content.innerHTML=state.sources.map((source,index)=>
            renderSourceRow(source,index,state.disabled.has(source.id),counts.get(source.id)??0)).join('')
            || `<p class="calendar__empty-note">${esc(label('noSources'))}</p>`;
        return this.drawer.element;
    }
    destroy(){this.drawer.destroy();}
}

export function renderCalendarSidebar(root:HTMLElement,state:SidebarViewState,sources:CalendarSources):void {
    const today = dateKey(new Date());
    const nextUp = findNextUp(state.visibleEvents);
    root.innerHTML = `${state.showTitle ? `<h2 class="calendar__sidebar-title">${esc(label('title'))}</h2>` : ''}
        <div class="calendar__search-box">
            <span class="calendar__search-icon">${CHAT_ICONS.search}</span>
            <input type="search" class="calendar__search-input" data-calendar-search value="${escapeAttr(state.query)}" placeholder="${escapeAttr(label('searchPlaceholder'))}" aria-label="${escapeAttr(label('search'))}">
            ${state.query ? `<button type="button" class="calendar__icon-btn calendar__search-clear" data-calendar-action="clear-search" aria-label="${escapeAttr(label('searchClear'))}">${esc(ACTION_ICONS.close)}</button>` : ''}
        </div>
        ${renderMiniCalendar(state.miniMonth, state.selected, today, state.visibleEvents)}
        ${renderNextUpCard(nextUp, state.sources)}
        <div class="calendar__sidebar-footer">
            <button type="button" class="calendar__manage-btn" data-calendar-action="scanners">${esc(label('manageSources'))}</button>
            <span class="calendar__snapshot-note">${esc(label('snapshotBadge'))}</span>
        </div>`;
    root.lastElementChild!.before(sources.update(state));
}

function renderMiniCalendar(miniMonth: Date, selected: string, today: string, events: CalendarEvent[]): string {
    const heading = formatCalendarDate(miniMonth, getLocale(), {year: 'numeric', month: 'short'});
    const monthPrefix = dateKey(miniMonth).slice(0, 7);
    const days = monthDays(miniMonth);
    const headers = weekdayNames('narrow').map(name => `<span class="calendar__mini-weekday">${esc(name)}</span>`).join('');
    const cells = days.map(day => {
        const matches = events.filter(event => onDay(event, day));
        const hasConflict = matches.length > 1 && detectDayConflicts(matches, day).pairs > 0;
        const dot = hasConflict ? '<span class="calendar__mini-dot calendar__mini-dot--conflict"></span>'
            : matches.length ? '<span class="calendar__mini-dot"></span>' : '';
        return `<button type="button" class="calendar__mini-day" data-calendar-day="${day}" data-outside="${day.slice(0, 7) !== monthPrefix}" data-selected="${day === selected}"${day === today ? ' aria-current="date"' : ''} aria-label="${day}"><span>${Number(day.slice(-2))}</span>${dot}</button>`;
    }).join('');
    return `<section class="calendar__mini">
        <header class="calendar__mini-header">
            <strong class="calendar__mini-title">${esc(heading)}</strong>
            <div class="calendar__mini-nav">
                <button type="button" class="calendar__icon-btn" data-calendar-action="mini-prev" aria-label="${escapeAttr(label('miniPrev'))}">${CALENDAR_ICONS.prev}</button>
                <button type="button" class="calendar__icon-btn" data-calendar-action="mini-next" aria-label="${escapeAttr(label('miniNext'))}">${CALENDAR_ICONS.next}</button>
            </div>
        </header>
        <div class="calendar__mini-grid">${headers}${cells}</div>
    </section>`;
}

function renderNextUpCard(nextUp: NextUpItem | undefined, sources: CalendarSource[]): string {
    if (!nextUp) {
        return `<div class="calendar__pulse calendar__pulse--calm"><span class="calendar__pulse-label">${esc(label('noUpcoming'))}</span></div>`;
    }
    const badge = nextUp.kind === 'ongoing' ? label('ongoing') : label('nextUp');
    const timing = nextUp.kind === 'ongoing' ? label('remaining', {duration: formatDuration(nextUp.minutes)}) : formatCountdown(nextUp.minutes);
    const color = eventColor(nextUp.event, sources);
    return `<button type="button" class="calendar__pulse" data-pulse-kind="${nextUp.kind}" data-calendar-event="${escapeAttr(nextUp.event.key)}" style="--calendar-event-color:${color}">
        <span class="calendar__pulse-top"><span class="calendar__pulse-badge">${esc(badge)}</span><span class="calendar__pulse-eta">${esc(timing)}</span></span>
        <strong class="calendar__pulse-title">${esc(nextUp.event.title || label('untitled'))}</strong>
        <span class="calendar__pulse-meta">${esc(timeRangeLabel(nextUp.event))}</span>
    </button>`;
}

function renderSourceRow(source: CalendarSource, index: number, isDisabled: boolean, count: number): string {
    const archived = source.archivedAt ? `${label('archivedAt')}: ${formatDateTime(new Date(source.archivedAt), getLocale())}` : '';
    return `<label class="calendar__source" title="${escapeAttr(archived || source.name)}">
        <input type="checkbox" class="calendar__source-check" data-calendar-source="${escapeAttr(source.id)}"${isDisabled ? '' : ' checked'}>
        <span class="calendar__source-color" style="background:${sourceColor(index)}"></span>
        <span class="calendar__source-body">
            <span class="calendar__source-name">${esc(source.name)}</span>
            ${archived ? `<small class="calendar__source-meta">${esc(archived)}</small>` : ''}
        </span>
        <span class="calendar__source-count">${count}</span>
    </label>`;
}

function countEventsBySource(events: CalendarEvent[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const event of events) counts.set(event.sourceId, (counts.get(event.sourceId) ?? 0) + 1);
    return counts;
}
