import {FSError, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {activityWindow, within, type ActivityWindowQuery} from './activity-time-window';

const ENTRY_LIMIT = 10_000;
const DIRECTORY_LIMIT = 512;
const RESULT_LIMIT = 50;

export interface NoteActivityQuery extends ActivityWindowQuery {query?: string}
type Note = {title: string; path: string; url: string; createdAt?: number; updatedAt?: number;
    createdInWindow: boolean; updatedInWindow: boolean; activityAt: number};

export async function readNoteActivity(files: IFileSystem, query: NoteActivityQuery, signal: AbortSignal, now = Date.now()) {
    const interval = activityWindow(query, now);
    const keyword = query.query?.trim().toLocaleLowerCase();
    const notes: Note[] = [];
    let missingTimestamps = 0;
    const coverage = await scanNotes(files, signal, node => {
        const title = typeof node.metadata.title === 'string' && node.metadata.title.trim() ? node.metadata.title : node.name;
        if (keyword && ![title, node.path].some(value => value.toLocaleLowerCase().includes(keyword))) return;
        const createdAt = usableTimestamp(node.createdAt), updatedAt = usableTimestamp(node.modifiedAt);
        if (createdAt === undefined || updatedAt === undefined) missingTimestamps++;
        const createdInWindow = within(interval, createdAt), updatedInWindow = within(interval, updatedAt) && updatedAt !== createdAt;
        const activityAt = Math.max(createdInWindow ? createdAt ?? 0 : 0, updatedInWindow ? updatedAt ?? 0 : 0);
        if (activityAt) notes.push({title, path: node.path, url: '#/notes/' + encodeURIComponent(node.path),
            createdAt, updatedAt, createdInWindow, updatedInWindow, activityAt});
    });
    notes.sort((a, b) => b.activityAt - a.activityAt || a.path.localeCompare(b.path));
    return {
        navigation: 'notes', timeWindow: {fromUtc: new Date(interval.start).toISOString(), toUtc: new Date(interval.end).toISOString()},
        items: notes.slice(0, RESULT_LIMIT), count: notes.length, omitted: Math.max(0, notes.length - RESULT_LIMIT),
        created: notes.filter(note => note.createdInWindow).length, updated: notes.filter(note => note.updatedInWindow).length,
        complete: coverage.complete && missingTimestamps === 0, coverage: {...coverage, missingTimestamps},
    };
}

async function scanNotes(files: IFileSystem, signal: AbortSignal, visit: (node: FSNode) => void) {
    const options = {signal, timeoutMs: 5000};
    await requireNotesRoot(files, options);
    const pending = ['/'];
    let scannedEntries = 0, inspectedEntries = 0, scannedDirectories = 0;
    for (const path of pending) {
        signal.throwIfAborted();
        if (scannedDirectories >= DIRECTORY_LIMIT) return {complete: false, scannedEntries, scannedDirectories, code: 'NOTE_DIRECTORY_LIMIT'};
        const nodes = await files.driver.getChildren(path, options);
        scannedDirectories++;
        scannedEntries += nodes.length;
        for (const node of nodes) {
            signal.throwIfAborted();
            if (++inspectedEntries > ENTRY_LIMIT) return {complete: false, scannedEntries, scannedDirectories, code: 'NOTE_ENTRY_LIMIT'};
            if (!isVisible(node)) continue;
            if (node.type === 'directory') pending.push(node.path);
            else if (node.type === 'file' && /\.(?:md|mdx|markdown|mind|txt)$/i.test(node.name)) visit(node);
        }
    }
    return {complete: true, scannedEntries, scannedDirectories};
}

async function requireNotesRoot(files: IFileSystem, options: {signal: AbortSignal; timeoutMs: number}) {
    options.signal.throwIfAborted();
    const root = await files.driver.getNode('/', options);
    if (root?.type !== 'directory') throw new FSError('ENOENT', 'The notes navigation is unavailable');
    if (!isVisible(root)) throw new FSError('EACCES', 'The notes navigation is protected');
}

function isVisible(node: FSNode): boolean {
    return !node.name.startsWith('.') && node.name !== 'node_modules' && !node.metadata.isProtected && !node.tags.includes('private');
}

function usableTimestamp(at: number): number | undefined {return Number.isFinite(at) && at > 0 ? at : undefined;}
