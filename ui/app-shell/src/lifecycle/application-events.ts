import {createModuleLogger, randomUUID} from '@nestos/common';
import {ApplicationEventFeed} from '@nestos/app-transport/application';
import type {ApplicationEventFact, ApplicationEvents} from '@nestos/app-contracts/services';
import type {EventCursor} from '@nestos/vfs-core';

const log = createModuleLogger('shell-events');
const reset: ApplicationEventFact = {type: 'runtime.reset'};

/** One browser owns one cursor. Events invalidate views and never replay commands. */
export class ShellApplicationEvents {
    private cursor?: EventCursor;
    private feed?: ApplicationEventFeed;
    private pending?: Promise<void>;
    private timer?: ReturnType<typeof setInterval>;
    private closed = false;
    private started = false;
    private needsReset = false;
    private caughtUp = false;
    private unread?: number;
    private readonly badgeListeners = new Set<(count: number) => void>();
    generation = 0;
    private readonly listeners=new Set<(events:readonly ApplicationEventFact[])=>void|Promise<void>>();
    subscribe(listener:(events:readonly ApplicationEventFact[])=>void|Promise<void>):()=>void {
        if(this.closed)return ()=>{};
        this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};
    }
    subscribeNotificationCount(listener: (count: number) => void): () => void {
        if (this.closed) return () => {};
        this.badgeListeners.add(listener);
        if (this.unread !== undefined) listener(this.unread);
        return () => {this.badgeListeners.delete(listener);};
    }
    constructor(private readonly source: Pick<ApplicationEvents, 'eventBaseline' | 'readEvents' | 'onChange'>,
        private readonly invalidate: (event: ApplicationEventFact) => void | Promise<void>,
        private readonly visible: () => boolean, private readonly hintDelayMs = 350) {}

    /** Capture before loading snapshots; preloaded snapshots need a fresh invalidation. */
    async prepare(preloaded = false,baseline?:EventCursor, unread?: number): Promise<void> {
        const started = Date.now();
        this.needsReset = preloaded && !baseline;
        this.caughtUp = baseline !== undefined && unread !== undefined;
        this.unread = unread;
        try {this.cursor = baseline??await this.source.eventBaseline();}
        catch (error) {this.needsReset = true; this.report('baseline', error, started);}
    }
    async start(): Promise<void> {
        if (this.closed || this.started) return;
        this.started = true;
        // Live updates arrive via source.onChange; keep a low-frequency 60s fallback poll only for missed hints.
        this.timer = setInterval(() => {if (this.visible()) void this.refresh();}, 60000);
        await this.refresh();
    }
    refresh(): Promise<void> {
        if (this.closed || !this.started) return Promise.resolve();
        const started = Date.now();
        return this.pending ??= this.connect().catch(error => this.report('replay', error, started))
            .finally(() => {this.pending = undefined;});
    }
    close(): void {
        this.closed = true; clearInterval(this.timer); this.feed?.close();this.listeners.clear();this.badgeListeners.clear();
    }
    private async connect(): Promise<void> {
        const started = Date.now(), operationId = randomUUID();
        if (!this.cursor) {this.cursor = await this.source.eventBaseline(); this.needsReset = true;}
        if (this.closed) return;
        if (this.needsReset) {await this.deliver(reset); this.needsReset = false;}
        if (this.closed) return;
        if (this.feed) {await this.feed.refresh(); return;}
        const feed = new ApplicationEventFeed(this.source, this.cursor, {
            ...(this.badgeListeners.size > 0 && {notificationCount: (unread: number) => {
                this.unread = unread;
                for (const listener of this.badgeListeners) listener(unread);
            }}),
            receiveBatch: events => this.deliverBatch(events.map(event=>event.value)),
            receive: event => ['runtime.reset', 'source.reset'].includes(event.value.type) ? undefined : this.deliver(event.value),
            reset: () => this.deliver(reset), failure: error => this.report('consume', error),
        }, {delayMs: this.hintDelayMs, visible: this.visible});
        this.feed = feed;
        const caughtUp = this.caughtUp;
        this.caughtUp = false;
        try {await feed.start(caughtUp);}
        catch (error) {this.cursor = feed.getCursor(); feed.close(); this.feed = undefined; throw error;}
        if (!this.closed) log.info('events.subscribe', {operationId, stage: 'ready', result: 'success', durationMs: Date.now() - started});
    }
    private deliver(event:ApplicationEventFact):Promise<void> {return this.deliverBatch([event]);}
    private async deliverBatch(events:readonly ApplicationEventFact[]):Promise<void> {
        if(this.closed)return;
        this.generation+=events.length;
        const work=events.map(event=>this.invalidate(event));
        for(const listener of this.listeners)work.push(Promise.resolve().then(()=>listener(events)));
        await Promise.all(work);
    }
    private report(stage: string, error: unknown, started = Date.now()): void {
        if (this.closed) return;
        const code = (error as {code?: unknown})?.code;
        log.warn('events.subscribe', {operationId: randomUUID(), stage, result: 'failure',
            durationMs: Date.now() - started,
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'EVENT_FEED_FAILED'});
    }
}

/** Route hints to the workspace that owns the corresponding snapshots. */
export function workspaceConsumesEvent(kind: string | undefined, event: ApplicationEventFact): boolean {
    if (event.type === 'runtime.reset' || event.type === 'source.reset') return true;
    if (kind === 'chat') return /^(?:session\.|task\.|repository\.|room\.|project\.file\.|node:)/.test(event.type);
    if (kind === 'kanban') return event.type.startsWith('kanban.') || event.type==='room.changed';
    if (kind === 'mail' && (event.type === 'mail.read.changed' || event.type === 'mail.archive.changed')) return true;
    if (kind === 'twin' || kind === 'toolbox') return event.type === 'scanner.changed';
    return kind !== 'toolbox' && event.type.startsWith('node:');
}
