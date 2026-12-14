import {formatCalendarDate, getDisplayTimeZone} from '@nestos/ui-common';
import {ACTION_ICONS, CALENDAR_ICONS, escapeAttr, escapeHTML, getLocale} from '@nestos/common';
import {dateKey, monthDays, onDay, parseDateKey, weekDays, type CalendarEvent, type CalendarSource, type CalendarViewMode} from './model';
import {detectDayConflicts, groupEventsByDay, groupMatchingEvents, sortDayEvents} from './insights';
import {eventColor, label, relativeDayTag, startClockLabel, timeRangeLabel, weekdayNames} from './format';
import {renderDayTimeline, renderWeekTimeline} from './timeline';
import {renderCalendarInspector} from './inspector';

export {label} from './format';
export {renderCalendarSidebar as calendarSidebar} from './sidebar';

const esc = escapeHTML;
const VIEW_MODES: readonly CalendarViewMode[] = ['month', 'week', 'day', 'agenda'];

export interface MainViewState {
    viewMode: CalendarViewMode;
    month: Date;
    selected: string;
    events: CalendarEvent[];
    sources: CalendarSource[];
    detail?: CalendarEvent;
    query: string;
    aiEnabled: boolean;
    aiOpen: boolean;
    aiBusy: boolean;
    aiError?: string;
    aiPrompt: string;
    copiedLocation: boolean;
}

export function renderCalendarMain(state: MainViewState): string {
    const heading = formatPeriodHeading(state.viewMode, state.month, state.selected);
    const searching = state.query.trim().length > 0;
    return `${renderToolbar(heading, state)}
        ${state.aiEnabled && state.aiOpen ? renderAiBar(state) : ''}
        <div class="calendar__workspace">
            <div class="calendar__canvas">
                ${searching ? renderSearchResults(state.events, state.sources, state.detail?.key) : renderPrimaryView(state, heading)}
            </div>
            ${renderCalendarInspector({selected: state.selected, events: state.events, sources: state.sources,
                detail: state.detail, aiEnabled: state.aiEnabled, aiBusy: state.aiBusy, copiedLocation: state.copiedLocation})}
        </div>`;
}

function formatPeriodHeading(mode: CalendarViewMode, month: Date, selected: string): string {
    const locale = getLocale();
    if (mode === 'week') {
        const days = weekDays(selected);
        const start = formatCalendarDate(parseDateKey(days[0]!), locale, {month: 'short', day: 'numeric'});
        const end = formatCalendarDate(parseDateKey(days[6]!), locale, {month: 'short', day: 'numeric', year: 'numeric'});
        return `${start} – ${end}`;
    }
    if (mode === 'day') return formatCalendarDate(parseDateKey(selected), locale, {year: 'numeric', month: 'long', day: 'numeric', weekday: 'short'});
    return formatCalendarDate(month, locale, {year: 'numeric', month: 'long'});
}

function renderToolbar(heading: string, state: MainViewState): string {
    const switcher = VIEW_MODES.map(mode =>
        `<button type="button" class="calendar__segment" data-calendar-view="${mode}" aria-pressed="${state.viewMode === mode}">${esc(label(`view.${mode}`))}</button>`).join('');
    return `<header class="calendar__toolbar">
        <div class="calendar__toolbar-left">
            <div class="calendar__nav-group">
                <button type="button" class="calendar__icon-btn" data-calendar-action="previous" aria-label="${escapeAttr(label('previousPeriod'))}">${CALENDAR_ICONS.prev}</button>
                <button type="button" class="calendar__today-btn" data-calendar-action="today">${esc(label('today'))}</button>
                <button type="button" class="calendar__icon-btn" data-calendar-action="next" aria-label="${escapeAttr(label('nextPeriod'))}">${CALENDAR_ICONS.next}</button>
            </div>
            <h2 class="calendar__heading">${esc(heading)}</h2>
            <span class="calendar__tz-pill" title="${escapeAttr(label('timezone'))}">${ACTION_ICONS.clock}<span>${esc(getDisplayTimeZone())}</span></span>
        </div>
        <div class="calendar__toolbar-right">
            <div class="calendar__segmented" role="group" aria-label="${escapeAttr(label('viewSwitcher'))}">${switcher}</div>
            ${state.aiEnabled ? `<button type="button" class="calendar__ai-toggle" data-calendar-action="toggle-ai" aria-pressed="${state.aiOpen}">${ACTION_ICONS.ai}<span>${esc(label('ai.toggle'))}</span></button>` : ''}
            <button type="button" class="calendar__icon-btn" data-calendar-action="refresh" aria-label="${escapeAttr(label('refresh'))}" title="${escapeAttr(label('refresh'))}">${ACTION_ICONS.refreshView}</button>
        </div>
    </header>`;
}

function renderAiBar(state: MainViewState): string {
    const weekConflicts = countWeekConflicts(state.events, state.selected);
    const conflictChipLabel = weekConflicts > 0 ? `${label('ai.action.conflicts')} (${weekConflicts})` : label('ai.action.conflicts');
    return `<section class="calendar__ai-bar" aria-label="${escapeAttr(label('ai.title'))}"${state.aiBusy ? ' aria-busy="true"' : ''}>
        <form class="calendar__ai-form" data-calendar-ai-form>
            <span class="calendar__ai-icon">${ACTION_ICONS.ai}</span>
            <input type="text" class="calendar__ai-input" data-calendar-ai-input value="${escapeAttr(state.aiPrompt)}" placeholder="${escapeAttr(label('ai.placeholder'))}" aria-label="${escapeAttr(label('ai.title'))}"${state.aiBusy ? ' disabled' : ''}>
            <button type="submit" class="calendar__ai-submit"${state.aiBusy ? ' disabled' : ''}>${CALENDAR_ICONS.send}<span>${esc(label('ai.send'))}</span></button>
        </form>
        <div class="calendar__ai-chips">
            <button type="button" class="calendar__ai-chip" data-calendar-ai="briefing"${state.aiBusy ? ' disabled' : ''}>${esc(label('ai.action.briefing'))}</button>
            <button type="button" class="calendar__ai-chip" data-calendar-ai="week-plan"${state.aiBusy ? ' disabled' : ''}>${esc(label('ai.action.weekPlan'))}</button>
            <button type="button" class="calendar__ai-chip${weekConflicts > 0 ? ' calendar__ai-chip--warn' : ''}" data-calendar-ai="conflicts"${state.aiBusy ? ' disabled' : ''}>${esc(conflictChipLabel)}</button>
            ${state.aiBusy ? `<span class="calendar__ai-status">${esc(label('ai.thinking'))}</span>` : ''}
            ${state.aiError ? `<span class="calendar__ai-error" role="alert">${esc(state.aiError)}</span>` : ''}
        </div>
    </section>`;
}

function renderPrimaryView(state: MainViewState, heading: string): string {
    if (state.viewMode === 'week') return renderWeekTimeline(state.selected, state.events, state.sources, state.detail?.key);
    if (state.viewMode === 'day') return renderDayTimeline(state.selected, state.events, state.sources, state.detail?.key);
    if (state.viewMode === 'agenda') return renderAgendaSchedule(state.selected, state.events, state.sources, state.detail?.key);
    return renderMonthGrid(state.month, state.selected, state.events, state.sources, state.detail?.key, heading);
}

function renderMonthGrid(month: Date, selected: string, events: CalendarEvent[], sources: CalendarSource[],
    detailKey: string | undefined, heading: string): string {
    const weekdays = weekdayNames('short');
    const today = dateKey(new Date()), monthPrefix = dateKey(month).slice(0, 7);
    const cells = monthDays(month).map((day, index) => renderMonthCell(day, index % 7 >= 5, day.slice(0, 7) !== monthPrefix, day === selected, day === today, events, sources, detailKey)).join('');
    return `<div class="calendar__grid" aria-label="${escapeAttr(heading)}">
        ${weekdays.map((name, index) => `<div class="calendar__weekday" data-weekend="${index >= 5}">${esc(name)}</div>`).join('')}
        ${cells}
    </div>`;
}

function renderMonthCell(day: string, weekend: boolean, outside: boolean, selected: boolean, today: boolean,
    events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    const matches = sortDayEvents(events.filter(event => onDay(event, day)));
    const conflicts = matches.length > 1 ? detectDayConflicts(matches, day).keys : new Set<string>();
    const chips = matches.slice(0, 3).map(event => {
        const color = eventColor(event, sources);
        const time = event.allDay ? '' : `<span class="calendar__chip-time">${esc(startClockLabel(event))}</span>`;
        const warn = conflicts.has(event.key) ? '<span class="calendar__chip-conflict"></span>' : '';
        return `<button type="button" class="calendar__chip" data-allday="${event.allDay}" data-active="${event.key === detailKey}" style="--calendar-event-color:${color}" data-calendar-event="${escapeAttr(event.key)}">${time}<span class="calendar__chip-title">${esc(event.title || label('untitled'))}</span>${warn}</button>`;
    }).join('');
    const more = matches.length > 3 ? `<button type="button" class="calendar__more-btn" data-calendar-day="${day}">${esc(label('moreEvents', {count: matches.length - 3}))}</button>` : '';
    return `<div class="calendar__day" data-outside="${outside}" data-selected="${selected}" data-weekend="${weekend}" data-today="${today}">
        <div class="calendar__day-head">
            <button type="button" class="calendar__date" data-calendar-day="${day}" aria-pressed="${selected}" aria-label="${day}"${today ? ' aria-current="date"' : ''}>${Number(day.slice(-2))}</button>
        </div>
        <div class="calendar__day-events">${chips}${more}</div>
    </div>`;
}

function renderAgendaSchedule(selected: string, events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    const groups = groupEventsByDay(events, selected, 30);
    if (!groups.length) return `<div class="calendar__schedule-empty"><p>${esc(label('agendaEmpty'))}</p></div>`;
    return `<div class="calendar__schedule">${groups.map(group => renderScheduleGroup(group.day, group.events, sources, detailKey)).join('')}</div>`;
}

function renderSearchResults(events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    const groups = groupMatchingEvents(events);
    const banner = `<div class="calendar__search-banner">
        <span>${esc(label('searchResults', {count: events.length}))}</span>
        <button type="button" class="calendar__text-btn" data-calendar-action="clear-search">${esc(label('searchClear'))}</button>
    </div>`;
    if (!groups.length) return `${banner}<div class="calendar__schedule-empty"><p>${esc(label('searchEmpty'))}</p></div>`;
    return `${banner}<div class="calendar__schedule">${groups.map(group => renderScheduleGroup(group.day, group.events, sources, detailKey)).join('')}</div>`;
}

function renderScheduleGroup(day: string, events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    const date = parseDateKey(day), locale = getLocale();
    const weekday = formatCalendarDate(date, locale, {weekday: 'short'});
    const monthDay = formatCalendarDate(date, locale, {month: 'short', day: 'numeric'});
    const rel = relativeDayTag(day);
    const conflicts = detectDayConflicts(events, day).keys;
    const rows = events.map(event => `<button type="button" class="calendar__schedule-item" data-calendar-event="${escapeAttr(event.key)}" data-active="${event.key === detailKey}" data-conflict="${conflicts.has(event.key)}" style="--calendar-event-color:${eventColor(event, sources)}">
        <span class="calendar__schedule-time">${esc(timeRangeLabel(event))}</span>
        <span class="calendar__schedule-body">
            <strong class="calendar__schedule-title">${esc(event.title || label('untitled'))}</strong>
            ${event.location ? `<span class="calendar__schedule-loc">${esc(event.location)}</span>` : ''}
        </span>
        ${conflicts.has(event.key) ? `<span class="calendar__badge calendar__badge--conflict">${esc(label('conflictBadge'))}</span>` : ''}
        <span class="calendar__schedule-source">${esc(event.sourceName)}</span>
    </button>`).join('');
    return `<section class="calendar__schedule-group">
        <button type="button" class="calendar__schedule-date" data-calendar-day="${day}">
            <span class="calendar__schedule-num">${Number(day.slice(-2))}</span>
            <span class="calendar__schedule-daymeta">${esc(weekday)} · ${esc(monthDay)}${rel ? ` · ${esc(rel)}` : ''}</span>
        </button>
        <div class="calendar__schedule-rows">${rows}</div>
    </section>`;
}

function countWeekConflicts(events: CalendarEvent[], selected: string): number {
    return weekDays(selected).reduce((sum, day) => sum + detectDayConflicts(events, day).pairs, 0);
}
