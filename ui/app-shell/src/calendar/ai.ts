import {createModuleLogger, randomUUID, type NavigationRequest} from '@nestos/common';
import {getDisplayTimeZone, formatDateTime} from '@nestos/ui-common';
import type {ApplicationBackend, ApplicationServices} from '@nestos/app-contracts/services';
import type {AppUI} from '../types';
import {createContentSelectionChat} from '../browser/document-chat';
import {durationMinutes, onDay, weekDays, type CalendarEvent} from './model';
import {formatMinuteClock, sortDayEvents, summarizeDay} from './insights';
import {formatDuration, label, personLabel, timeRangeLabel} from './format';

const log = createModuleLogger('calendar-ai');
const MAX_CONTEXT_CHARS = 12000;
const MAX_DESC_CHARS = 800;

export type CalendarAiAction = 'briefing' | 'week-plan' | 'conflicts' | 'event-prep' | 'event-followup' | 'schedule-focus' | 'ask';

export interface CalendarAiRequest {
    operationId: string;
    action: CalendarAiAction;
    title: string;
    prompt: string;
    context: string;
    eventCount: number;
}

export type CalendarAiHandler = (request: CalendarAiRequest, signal: AbortSignal) => Promise<void>;

export function buildCalendarAiRequest(action: CalendarAiAction, params: {
    selectedDay: string; events: CalendarEvent[]; detail?: CalendarEvent; question?: string;
}): CalendarAiRequest {
    const operationId = randomUUID();
    if ((action === 'event-prep' || action === 'event-followup') && params.detail) {
        const event = params.detail;
        const promptKey = action === 'event-prep' ? 'ai.prompt.eventPrep' : 'ai.prompt.eventFollowup';
        return {operationId, action, title: `${label(action === 'event-prep' ? 'ai.action.eventPrep' : 'ai.action.eventFollowup')} · ${event.title || label('untitled')}`,
            prompt: label(promptKey), context: formatEventContext(event), eventCount: 1};
    }
    if (action === 'week-plan') {
        const days = weekDays(params.selectedDay), range = `${days[0]} – ${days[6]}`;
        const built = formatRangeContext(params.events, days);
        return {operationId, action, title: `${label('ai.action.weekPlan')} · ${days[0]}`,
            prompt: label('ai.prompt.weekPlan', {range}), context: built.text, eventCount: built.count};
    }
    if (action === 'conflicts') {
        const days = weekDays(params.selectedDay);
        const built = formatRangeContext(params.events, days, true);
        return {operationId, action, title: `${label('ai.action.conflicts')} · ${params.selectedDay}`,
            prompt: label('ai.prompt.conflicts', {date: params.selectedDay}), context: built.text, eventCount: built.count};
    }
    if (action === 'schedule-focus') {
        const built = formatDayContext(params.events, params.selectedDay);
        return {operationId, action, title: `${label('ai.action.scheduleFocus')} · ${params.selectedDay}`,
            prompt: label('ai.prompt.scheduleFocus', {date: params.selectedDay}), context: built.text, eventCount: built.count};
    }
    if (action === 'ask') {
        const days = weekDays(params.selectedDay);
        const built = formatRangeContext(params.events, days);
        const question = (params.question ?? '').trim();
        return {operationId, action, title: `${label('ai.title')} · ${question.slice(0, 24) || params.selectedDay}`,
            prompt: question, context: built.text, eventCount: built.count};
    }
    const built = formatDayContext(params.events, params.selectedDay);
    return {operationId, action: 'briefing', title: `${label('ai.action.briefing')} · ${params.selectedDay}`,
        prompt: label('ai.prompt.briefing', {date: params.selectedDay}), context: built.text, eventCount: built.count};
}

function formatEventContext(event: CalendarEvent): string {
    const lines = [
        `Timezone: ${getDisplayTimeZone()}`,
        `Title: ${event.title || label('untitled')}`,
        `Time: ${event.allDay ? `${event.start} -> ${event.end} (All day)` : `${formatDateTime(new Date(event.start))} -> ${formatDateTime(new Date(event.end))} (${formatDuration(durationMinutes(event))})`}`,
        `Source: ${event.sourceName}`,
    ];
    if (event.location) lines.push(`Location: ${event.location}`);
    if (event.organizer) lines.push(`Organizer: ${personLabel(event.organizer)}`);
    if (event.attendees.length) lines.push(`Attendees (${event.attendees.length}): ${event.attendees.slice(0, 20).map(item => `${personLabel(item)}${item.status ? ` [${item.status}]` : ''}`).join(', ')}`);
    if (event.description) lines.push(`Description:\n${event.description.slice(0, MAX_DESC_CHARS)}`);
    return lines.join('\n').slice(0, MAX_CONTEXT_CHARS);
}

function formatDayContext(events: CalendarEvent[], day: string): {text: string; count: number} {
    const summary = summarizeDay(events, day);
    const dayEvents = sortDayEvents(events.filter(event => onDay(event, day)));
    const lines = [`Date: ${day} (${getDisplayTimeZone()})`,
        `Load: ${summary.totalCount} events, ${summary.busyMinutes}m scheduled, ${summary.freeMinutes}m free, ${summary.conflictCount} conflict(s)`];
    if (summary.freeSlots.length) {
        lines.push(`Free slots (09:00-18:00): ${summary.freeSlots.map(slot => `${formatMinuteClock(slot.startMin)}-${formatMinuteClock(slot.endMin)} (${slot.durationMin}m)`).join(', ')}`);
    }
    lines.push('Events:');
    for (const event of dayEvents) lines.push(formatEventBullet(event, summary.conflictKeys.has(event.key)));
    if (!dayEvents.length) lines.push('- (none)');
    return {text: lines.join('\n').slice(0, MAX_CONTEXT_CHARS), count: dayEvents.length};
}

function formatRangeContext(events: CalendarEvent[], days: string[], highlightFree = false): {text: string; count: number} {
    const lines = [`Range: ${days[0]} to ${days[days.length - 1]} (${getDisplayTimeZone()})`];
    let total = 0;
    for (const day of days) {
        const summary = summarizeDay(events, day);
        const dayEvents = sortDayEvents(events.filter(event => onDay(event, day)));
        total += dayEvents.length;
        const slots = highlightFree || summary.freeSlots.length
            ? ` | free: ${summary.freeSlots.map(slot => `${formatMinuteClock(slot.startMin)}-${formatMinuteClock(slot.endMin)}`).join(', ') || 'none'}` : '';
        lines.push(`\n## ${day} (${summary.totalCount} events, ${summary.busyMinutes}m busy${summary.conflictCount ? `, ${summary.conflictCount} conflicts` : ''}${slots})`);
        for (const event of dayEvents) lines.push(formatEventBullet(event, summary.conflictKeys.has(event.key)));
        if (!dayEvents.length) lines.push('- (no events)');
    }
    return {text: lines.join('\n').slice(0, MAX_CONTEXT_CHARS), count: total};
}

function formatEventBullet(event: CalendarEvent, conflict: boolean): string {
    const parts = [`- [${timeRangeLabel(event)}] ${event.title || label('untitled')}`];
    if (conflict) parts.push('[CONFLICT]');
    if (event.location) parts.push(`@ ${event.location.slice(0, 80)}`);
    if (event.attendees.length) parts.push(`(${event.attendees.length} attendees)`);
    parts.push(`(${event.sourceName})`);
    return parts.join(' ');
}

/** Launch a real NestOS chat conversation for an explicit calendar AI action. */
export function createCalendarAiHandler(services: ApplicationServices, backend: ApplicationBackend,
    prepare: AppUI['prepareChatSubmission'], navigate: (request: NavigationRequest) => Promise<void>): CalendarAiHandler {
    const submitSelection = prepare ? createContentSelectionChat(services, backend, prepare, navigate) : undefined;
    return async (request, signal) => {
        const started = Date.now(), stage = submitSelection ? 'submit' : 'draft';
        const text = `${request.prompt}\n\n\`\`\`calendar-snapshot\n${request.context}\n\`\`\``;
        try {
            signal.throwIfAborted();
            if (submitSelection) {
                await submitSelection({text, items: [{id: request.operationId, text}]}, signal);
            } else {
                const id = await backend.createSessionDraft({title: request.title, inputText: text});
                signal.throwIfAborted();
                await navigate({target: 'chat', resourceId: id, options: {newTab: true}});
            }
            log.info('calendar.ai', {operationId: request.operationId, action: request.action, stage, result: 'success', eventCount: request.eventCount, durationMs: Date.now() - started});
        } catch (error) {
            const code = safeAiCode(error);
            log.warn('calendar.ai', {operationId: request.operationId, action: request.action, stage, result: 'failure', code, eventCount: request.eventCount, durationMs: Date.now() - started});
            throw Object.assign(new Error(code), {code});
        }
    };
}

function safeAiCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,79}$/.test(code) ? code : 'CALENDAR_AI_FAILED';
}
