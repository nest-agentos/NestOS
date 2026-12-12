import {CursorFeed} from '@nestos/appbus/client';
import type {ApplicationEvents, ApplicationEventFact} from '@nestos/app-contracts/services';
import type {EventCursor, JournalEvent} from '@nestos/vfs-core';

export interface EventFeedHandlers {
    notificationCount?(unread: number): void;
    receiveBatch?(events: readonly JournalEvent<ApplicationEventFact>[]):void|Promise<void>;
    receive(event: JournalEvent<ApplicationEventFact>): void | Promise<void>;
    /** Reload domain snapshots; called when retention or a new storage incarnation invalidates the cursor. */
    reset(): void | Promise<void>;
    failure(error: unknown): void;
}
export type ApplicationEventSource = Pick<ApplicationEvents, 'eventBaseline' | 'readEvents' | 'onChange'>;

interface EventHintPolicy {delayMs: number; visible(): boolean}

/** One instance per browser/view. It never marks notifications read or acknowledges other consumers. */
export class ApplicationEventFeed extends CursorFeed<EventCursor, JournalEvent<ApplicationEventFact>> {
    constructor(source: ApplicationEventSource, after: EventCursor, handlers: EventFeedHandlers, hints?: EventHintPolicy) {
        super(after, {
            ...handlers, hints,
            subscribe: hint => source.onChange(hint),
            baseline: () => source.eventBaseline(),
            expired: error => (error as {code?: string})?.code === 'ECONFLICT',
            resetEvent: event => event.value.type === 'runtime.reset' || event.value.type === 'source.reset',
            position: (event, end) => ({streamId: end.streamId, sequence: event.sequence}),
            async read(cursor) {
                const page = handlers.notificationCount ? await source.readEvents(cursor,undefined,true)
                    : await source.readEvents(cursor);
                return {...page, applied() {
                    if (page.unreadNotifications !== undefined) handlers.notificationCount?.(page.unreadNotifications);
                }};
            },
        });
    }
}
