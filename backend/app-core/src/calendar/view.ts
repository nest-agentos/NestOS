import {workspaceRoot} from '@nestos/app-contracts';
import type {CalendarSnapshot, CalendarView, FileSystemsPort, ToolConnections} from '@nestos/app-contracts/services';
import {readCalendar} from './read';

type Names = Pick<ToolConnections, 'snapshot'>;

/** A calendar may only project names for the accounts already referenced by its own archive. */
async function nameSources(snapshot: CalendarSnapshot, names?: Names): Promise<CalendarSnapshot> {
    if (names && snapshot.sources.some(source => source.account)) {
        try {
            const accounts = new Map((await names.snapshot()).connections.map(row => [row.id, row.name]));
            for (const source of snapshot.sources) {
                const name = source.account && accounts.get(source.account);
                if (source.account && name) source.name = name + source.name.slice(source.account.length);
            }
        } catch {snapshot.warnings.push('CALENDAR_SOURCE_NAMES_UNAVAILABLE');}
    }
    const sources = new Map(snapshot.sources.map(source => [source.id, source.name]));
    for (const event of snapshot.events) event.sourceName = sources.get(event.sourceId) ?? event.sourceName;
    return snapshot;
}

/** Observe before the first read. The view only needs an invalidation, not a copy of each file event. */
export async function openCalendarView(vfs: Pick<FileSystemsPort, 'openFileSystem'>, names?: Names): Promise<CalendarView> {
    const files = await vfs.openFileSystem(workspaceRoot('calendar'));
    const lifetime = new AbortController(), listeners = new Set<() => void>();
    let revision = 0;
    const unsubscribe = files.onAny?.(event => {
        if (!event.type.startsWith('node:')) return;
        revision++;
        for (const listener of listeners) listener();
    });
    const read = async () => {
        lifetime.signal.throwIfAborted();
        return nameSources(await readCalendar(files, lifetime.signal), names);
    };
    const dispose = async () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort(); unsubscribe?.(); listeners.clear();
    };
    try {
        const cursor = revision, initial = await read();
        return {initial, dispose, readCalendar: read, onCalendarChange: listener => {
            lifetime.signal.throwIfAborted();
            listeners.add(listener);
            if (revision !== cursor) listener();
            return () => {listeners.delete(listener);};
        }};
    } catch (error) {await dispose(); throw error;}
}
