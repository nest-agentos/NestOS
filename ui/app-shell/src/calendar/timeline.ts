import {formatCalendarDate} from '@nestos/ui-common';
import {CALENDAR_ICONS, escapeAttr, escapeHTML, getLocale} from '@nestos/common';
import {dateKey, onDay, parseDateKey, weekDays, type CalendarEvent, type CalendarSource} from './model';
import {findFreeSlots, formatMinuteClock, layoutDayEvents, type PositionedEvent} from './insights';
import {eventColor, formatDuration, label, timeRangeLabel} from './format';

const esc = escapeHTML;
const HOUR_HEIGHT = 56;
const HOURS = Array.from({length: 24}, (_, index) => index);

export function renderWeekTimeline(selected: string, events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    return renderTimeGrid(weekDays(selected), selected, events, sources, detailKey, false);
}

export function renderDayTimeline(selected: string, events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    return renderTimeGrid([selected], selected, events, sources, detailKey, true);
}

function renderTimeGrid(days: string[], selected: string, events: CalendarEvent[], sources: CalendarSource[],
    detailKey: string | undefined, showFreeSlots: boolean): string {
    const today = dateKey(new Date()), now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const cols = days.length;
    return `<div class="calendar__timeline" data-timeline-cols="${cols}">
        <div class="calendar__timeline-head" style="--calendar-cols:${cols}">
            <div class="calendar__timeline-corner"></div>
            ${days.map(day => renderDayColumnHeader(day, selected, today)).join('')}
        </div>
        ${renderAllDayRow(days, events, sources, detailKey)}
        <div class="calendar__timeline-scroll" data-calendar-scroll>
            <div class="calendar__timeline-body" style="--calendar-cols:${cols};--calendar-hour-height:${HOUR_HEIGHT}px">
                <div class="calendar__timeline-axis">${HOURS.map(hour => `<div class="calendar__axis-hour">${String(hour).padStart(2, '0')}:00</div>`).join('')}</div>
                ${days.map(day => renderDayColumn(day, day === today ? nowMinutes : undefined, events, sources, detailKey, showFreeSlots)).join('')}
            </div>
        </div>
    </div>`;
}

function renderDayColumnHeader(day: string, selected: string, today: string): string {
    const date = parseDateKey(day), locale = getLocale();
    const weekday = formatCalendarDate(date, locale, {weekday: 'short'});
    return `<button type="button" class="calendar__col-head" data-calendar-day="${day}" data-selected="${day === selected}"${day === today ? ' aria-current="date"' : ''}>
        <span class="calendar__col-weekday">${esc(weekday)}</span>
        <span class="calendar__col-num">${Number(day.slice(-2))}</span>
    </button>`;
}

function renderAllDayRow(days: string[], events: CalendarEvent[], sources: CalendarSource[], detailKey?: string): string {
    const perDay = days.map(day => events.filter(event => event.allDay && onDay(event, day)));
    if (perDay.every(list => list.length === 0)) return '';
    return `<div class="calendar__allday-row" style="--calendar-cols:${days.length}">
        <div class="calendar__allday-label">${esc(label('allDay'))}</div>
        ${perDay.map(list => `<div class="calendar__allday-cell">${list.map(event =>
            `<button type="button" class="calendar__allday-chip" data-calendar-event="${escapeAttr(event.key)}" data-active="${event.key === detailKey}" style="--calendar-event-color:${eventColor(event, sources)}">${esc(event.title || label('untitled'))}</button>`
        ).join('')}</div>`).join('')}
    </div>`;
}

function renderDayColumn(day: string, nowMinutes: number | undefined, events: CalendarEvent[],
    sources: CalendarSource[], detailKey: string | undefined, showFreeSlots: boolean): string {
    const positioned = layoutDayEvents(events, day);
    const freeSlots = showFreeSlots ? findFreeSlots(events, day) : [];
    const lines = HOURS.map(() => '<div class="calendar__hour-slot"></div>').join('');
    const slotBands = freeSlots.map(slot => {
        const top = (slot.startMin / 60) * HOUR_HEIGHT, height = Math.max(24, ((slot.endMin - slot.startMin) / 60) * HOUR_HEIGHT);
        return `<div class="calendar__free-band" style="top:${top}px;height:${height}px"><span>${formatMinuteClock(slot.startMin)} – ${formatMinuteClock(slot.endMin)} · ${esc(formatDuration(slot.durationMin))} ${esc(label('freeSlotTag'))}</span></div>`;
    }).join('');
    const blocks = positioned.map(item => renderTimelineBlock(item, sources, detailKey, showFreeSlots)).join('');
    const nowLine = nowMinutes !== undefined
        ? `<div class="calendar__now-line" style="top:${(nowMinutes / 60) * HOUR_HEIGHT}px"><span class="calendar__now-dot"></span></div>` : '';
    return `<div class="calendar__day-col" data-day="${day}">${lines}${slotBands}${blocks}${nowLine}</div>`;
}

function renderTimelineBlock(item: PositionedEvent, sources: CalendarSource[], detailKey: string | undefined, detailed: boolean): string {
    const top = (item.startMin / 60) * HOUR_HEIGHT;
    const height = Math.max(24, ((item.endMin - item.startMin) / 60) * HOUR_HEIGHT - 2);
    const widthPct = 100 / item.columns, leftPct = item.column * widthPct;
    const compact = height < 44;
    const color = eventColor(item.event, sources);
    const conflictIcon = item.conflict ? `<span class="calendar__block-conflict" title="${escapeAttr(label('conflictBadge'))}">${CALENDAR_ICONS.conflict}</span>` : '';
    const extra = detailed && !compact && item.event.location
        ? `<span class="calendar__block-loc">${esc(item.event.location)}</span>` : '';
    return `<button type="button" class="calendar__block" data-calendar-event="${escapeAttr(item.event.key)}" data-active="${item.event.key === detailKey}" data-conflict="${item.conflict}" data-compact="${compact}" style="top:${top}px;height:${height}px;left:calc(${leftPct}% + 2px);width:calc(${widthPct}% - 4px);--calendar-event-color:${color}">
        <span class="calendar__block-head"><strong class="calendar__block-title">${esc(item.event.title || label('untitled'))}</strong>${conflictIcon}</span>
        ${!compact ? `<span class="calendar__block-time">${esc(timeRangeLabel(item.event))}</span>` : ''}${extra}
    </button>`;
}
