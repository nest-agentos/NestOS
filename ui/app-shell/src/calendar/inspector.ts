import {formatCalendarDate, formatDateTime} from '@nestos/ui-common';
import {ACTION_ICONS, CALENDAR_ICONS, CHAT_ICONS, escapeAttr, escapeHTML, getLocale} from '@nestos/common';
import {durationMinutes, onDay, parseDateKey, type CalendarAttendee, type CalendarEvent, type CalendarSource} from './model';
import {formatMinuteClock, sortDayEvents, summarizeDay, type DaySummary} from './insights';
import {eventColor, formatDuration, label, personLabel, relativeDayTag, timeRangeLabel} from './format';

const esc = escapeHTML;

export interface InspectorOptions {
    selected: string;
    events: CalendarEvent[];
    sources: CalendarSource[];
    detail?: CalendarEvent;
    aiEnabled: boolean;
    aiBusy: boolean;
    copiedLocation: boolean;
}

export function renderCalendarInspector(options: InspectorOptions): string {
    if (options.detail) return renderEventDetail(options.detail, options.sources, options.aiEnabled, options.aiBusy, options.copiedLocation);
    return renderDayInspector(options.selected, options.events, options.sources, options.aiEnabled, options.aiBusy);
}

function renderDayInspector(selected: string, events: CalendarEvent[], sources: CalendarSource[], aiEnabled: boolean, aiBusy: boolean): string {
    const summary = summarizeDay(events, selected);
    const dayEvents = sortDayEvents(events.filter(event => onDay(event, selected)));
    const dateHeading = formatCalendarDate(parseDateKey(selected), getLocale(), {month: 'short', day: 'numeric', weekday: 'short'});
    const rel = relativeDayTag(selected);
    return `<aside class="calendar__inspector" aria-label="${escapeAttr(dateHeading)}">
        <header class="calendar__inspector-head">
            <div class="calendar__inspector-title-row">
                <h3 class="calendar__inspector-title">${esc(dateHeading)}</h3>
                ${rel ? `<span class="calendar__day-tag">${esc(rel)}</span>` : ''}
            </div>
            ${renderDayMetrics(summary)}
        </header>
        <section class="calendar__agenda">
            ${dayEvents.map(event => renderDayEventCard(event, sources, summary.conflictKeys.has(event.key))).join('') || `<p class="calendar__empty-note">${esc(label('noEvents'))}</p>`}
        </section>
        ${renderFreeSlotsSection(summary, aiEnabled, aiBusy)}
        ${aiEnabled ? renderDayAiFooter(summary.conflictCount > 0, aiBusy) : ''}
    </aside>`;
}

function renderDayMetrics(summary: DaySummary): string {
    const pills = [
        `<span class="calendar__metric">${esc(label('stats.events', {count: summary.totalCount}))}</span>`,
        summary.busyMinutes > 0 ? `<span class="calendar__metric">${esc(label('stats.busy', {duration: formatDuration(summary.busyMinutes)}))}</span>` : '',
        summary.freeMinutes > 0 ? `<span class="calendar__metric calendar__metric--free">${esc(label('stats.free', {duration: formatDuration(summary.freeMinutes)}))}</span>` : '',
        summary.conflictCount > 0 ? `<span class="calendar__metric calendar__metric--conflict">${CALENDAR_ICONS.conflict}<span>${esc(label('stats.conflicts', {count: summary.conflictCount}))}</span></span>` : '',
    ].filter(Boolean);
    return `<div class="calendar__metrics">${pills.join('')}</div>`;
}

function renderDayEventCard(event: CalendarEvent, sources: CalendarSource[], conflict: boolean): string {
    const duration = event.allDay ? '' : formatDuration(durationMinutes(event));
    const meta = [
        event.location ? `<span class="calendar__event-meta-item">${CALENDAR_ICONS.location}<span>${esc(event.location)}</span></span>` : '',
        event.attendees.length ? `<span class="calendar__event-meta-item">${CALENDAR_ICONS.users}<span>${esc(label('attendeesCount', {count: event.attendees.length}))}</span></span>` : '',
        event.meetingUrl ? `<span class="calendar__event-meta-item calendar__event-meta-item--video">${CALENDAR_ICONS.video}</span>` : '',
    ].filter(Boolean).join('');
    return `<button type="button" class="calendar__event" data-calendar-event="${escapeAttr(event.key)}" data-conflict="${conflict}" style="--calendar-event-color:${eventColor(event, sources)}">
        <span class="calendar__event-top">
            <span class="calendar__event-time">${esc(timeRangeLabel(event))}</span>
            ${duration ? `<span class="calendar__event-dur">${esc(duration)}</span>` : ''}
            ${conflict ? `<span class="calendar__badge calendar__badge--conflict">${esc(label('conflictBadge'))}</span>` : ''}
        </span>
        <strong class="calendar__event-title">${esc(event.title || label('untitled'))}</strong>
        ${meta ? `<span class="calendar__event-meta">${meta}</span>` : ''}
        <small class="calendar__event-source">${esc(event.sourceName)}</small>
    </button>`;
}

function renderFreeSlotsSection(summary: DaySummary, aiEnabled: boolean, aiBusy: boolean): string {
    const body = summary.freeSlots.length
        ? `<div class="calendar__slot-list">${summary.freeSlots.map(slot =>
            `<div class="calendar__slot-pill"><span>${formatMinuteClock(slot.startMin)} – ${formatMinuteClock(slot.endMin)}</span><small>${esc(formatDuration(slot.durationMin))}</small></div>`).join('')}</div>`
        : `<p class="calendar__empty-note">${esc(label('noFreeSlots'))}</p>`;
    return `<section class="calendar__slots">
        <header class="calendar__slots-head">
            <span class="calendar__section-label">${CALENDAR_ICONS.focus}<span>${esc(label('freeSlots'))}</span></span>
            ${aiEnabled && summary.freeSlots.length ? `<button type="button" class="calendar__text-btn" data-calendar-ai="schedule-focus"${aiBusy ? ' disabled' : ''}>${esc(label('ai.action.scheduleFocus'))}</button>` : ''}
        </header>
        ${body}
    </section>`;
}

function renderDayAiFooter(hasConflicts: boolean, aiBusy: boolean): string {
    return `<div class="calendar__inspector-ai">
        <button type="button" class="calendar__ai-pill calendar__ai-pill--primary" data-calendar-ai="briefing"${aiBusy ? ' disabled' : ''}>${ACTION_ICONS.ai}<span>${esc(label('ai.action.briefing'))}</span></button>
        ${hasConflicts ? `<button type="button" class="calendar__ai-pill" data-calendar-ai="conflicts"${aiBusy ? ' disabled' : ''}>${CALENDAR_ICONS.conflict}<span>${esc(label('ai.action.conflicts'))}</span></button>` : ''}
    </div>`;
}

function renderEventDetail(event: CalendarEvent, sources: CalendarSource[], aiEnabled: boolean, aiBusy: boolean, copiedLocation: boolean): string {
    const color = eventColor(event, sources);
    const period = event.allDay ? `${event.start} → ${event.end} (${label('exclusiveEnd')})`
        : `${formatDateTime(new Date(event.start), getLocale())} → ${formatDateTime(new Date(event.end), getLocale())}`;
    const badges = [
        `<span class="calendar__detail-source"><span class="calendar__source-color" style="background:${color}"></span>${esc(event.sourceName)}</span>`,
        event.recurring ? `<span class="calendar__badge">${CALENDAR_ICONS.repeat}<span>${esc(label('recurring'))}</span></span>` : '',
        event.status === 'tentative' ? `<span class="calendar__badge calendar__badge--muted">${esc(label('status.tentative'))}</span>` : '',
    ].filter(Boolean).join('');
    return `<section class="calendar__inspector calendar__detail" aria-label="${escapeAttr(label('details'))}" style="--calendar-event-color:${color}">
        <header class="calendar__detail-head">
            <button type="button" class="calendar__text-btn" data-calendar-action="close">${CALENDAR_ICONS.prev}<span>${esc(label('backToDay'))}</span></button>
            <button type="button" class="calendar__icon-btn" data-calendar-action="close" aria-label="${escapeAttr(label('close'))}">${esc(ACTION_ICONS.close)}</button>
        </header>
        <div class="calendar__detail-badges">${badges}</div>
        <h3 class="calendar__detail-title">${esc(event.title || label('untitled'))}</h3>
        ${renderDetailLinks(event)}
        <dl class="calendar__detail-meta">
            <dt>${esc(label('time'))}</dt><dd>${esc(period)}${event.allDay ? '' : ` · ${esc(formatDuration(durationMinutes(event)))}`}</dd>
            ${event.timeZone ? `<dt>${esc(label('originalTimezone'))}</dt><dd>${esc(event.timeZone)}</dd>` : ''}
            ${event.location ? `<dt>${esc(label('location'))}</dt><dd class="calendar__location-row"><span>${esc(event.location)}</span><button type="button" class="calendar__icon-btn" data-calendar-action="copy-location" aria-label="${escapeAttr(label('copyLocation'))}" title="${escapeAttr(copiedLocation ? label('copied') : label('copyLocation'))}">${CHAT_ICONS.copy}</button></dd>` : ''}
            ${event.organizer ? `<dt>${esc(label('organizer'))}</dt><dd>${esc(personLabel(event.organizer))}</dd>` : ''}
        </dl>
        ${renderAttendees(event.attendees)}
        ${event.description ? `<p class="calendar__description">${esc(event.description)}</p>` : ''}
        ${aiEnabled ? renderEventAiActions(aiBusy) : ''}
    </section>`;
}

function renderDetailLinks(event: CalendarEvent): string {
    if (!event.meetingUrl && !event.htmlLink) return '';
    return `<div class="calendar__detail-links">
        ${event.meetingUrl ? `<a class="calendar__link-btn calendar__link-btn--primary" href="${escapeAttr(event.meetingUrl)}" target="_blank" rel="noopener noreferrer">${CALENDAR_ICONS.video}<span>${esc(label('joinMeeting'))}</span></a>` : ''}
        ${event.htmlLink ? `<a class="calendar__link-btn" href="${escapeAttr(event.htmlLink)}" target="_blank" rel="noopener noreferrer">${CALENDAR_ICONS.external}<span>${esc(label('openOriginal'))}</span></a>` : ''}
    </div>`;
}

function renderAttendees(attendees: CalendarAttendee[]): string {
    if (!attendees.length) return '';
    const rows = attendees.slice(0, 12).map(item => {
        const statusKey = item.status ? `attendee.${item.status}` : undefined;
        return `<li class="calendar__attendee">
            <span class="calendar__attendee-name">${esc(personLabel(item))}</span>
            <span class="calendar__attendee-tags">
                ${item.optional ? `<span class="calendar__badge calendar__badge--muted">${esc(label('attendee.optional'))}</span>` : ''}
                ${statusKey ? `<span class="calendar__badge calendar__badge--${item.status}">${esc(label(statusKey))}</span>` : ''}
            </span>
        </li>`;
    }).join('');
    return `<section class="calendar__attendees"><span class="calendar__section-label">${CALENDAR_ICONS.users}<span>${esc(label('attendees'))} (${attendees.length})</span></span><ul class="calendar__attendee-list">${rows}</ul></section>`;
}

function renderEventAiActions(aiBusy: boolean): string {
    return `<div class="calendar__detail-ai">
        <button type="button" class="calendar__ai-pill calendar__ai-pill--primary" data-calendar-ai="event-prep"${aiBusy ? ' disabled' : ''}>${ACTION_ICONS.ai}<span>${esc(label('ai.action.eventPrep'))}</span></button>
        <button type="button" class="calendar__ai-pill" data-calendar-ai="event-followup"${aiBusy ? ' disabled' : ''}>${ACTION_ICONS.chat}<span>${esc(label('ai.action.eventFollowup'))}</span></button>
    </div>`;
}
