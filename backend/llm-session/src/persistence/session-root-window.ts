import {FSError, type IFileSystem, type ISeqFileReadTransaction} from '@nestos/vfs-core';
import type {SeqRowPage, SeqRowQuery, SeqRowSchema} from '@nestos/vfs-core/seq';
import {NAVIGATION_PATH, readNavigationKeys} from './session-navigation-index';

const recent = {column: 'updatedAt', direction: 'desc'} as const;
const active = {column: 'archivedAt', direction: 'asc'} as const;
const schema: SeqRowSchema = {
    version: 1, keyPrefix: 'session-roots/',
    columns: {folder: {type: 'text', nullable: true}, updatedAt: {type: 'real'}, archivedAt: {type: 'real', nullable: true}},
    indexes: [
        {name: 'activeRecent', columns: [active, recent]},
        {name: 'folderRecent', columns: [{column: 'folder', direction: 'asc'}, active, recent]},
    ],
};

// SeqFile maintains these columns in the transaction that updates the navigation keys.
export async function prepareRootWindow(fs: IFileSystem) {
    const seq = fs.meta.seq;
    if (!fs.capabilities.structuredSeqFiles || !seq?.ioctl) return false;
    const describe = () => seq.ioctl!(NAVIGATION_PATH, 'seq.rows.describe.v1') as Promise<SeqRowSchema | null>;
    let current = await describe();
    if (!current) {
        try {await seq.ioctl(NAVIGATION_PATH, 'seq.rows.define.v1', {schema, expectedVersion: null});}
        catch (error) {
            if (!(error instanceof FSError) || error.code !== 'ECONFLICT') throw error;
        }
        current = await describe();
    }
    return current?.keyPrefix === schema.keyPrefix && current.version === schema.version;
}

export async function readRootWindow(tx: ISeqFileReadTransaction, folders: string[], limit: number, before?: number) {
    if (!tx.ioctl || folders.length > 100) return;
    if (!folders.length) return [];
    const window = before === undefined ? limit : limit + 8;
    const query: SeqRowQuery = {
        select: ['updatedAt'], limit: window + 1, orderBy: [recent],
        where: {and: [{column: 'folder', op: 'in', values: folders}, {column: 'archivedAt', op: 'eq', value: null}]},
    };
    if (before !== undefined) query.where = {and:[query.where!,{column:'updatedAt',op:'lte',value:before}]};
    const {rows} = await tx.ioctl(NAVIGATION_PATH, 'seq.rows.query.v1', query) as SeqRowPage;
    // Browser path ordering is host-specific. Never split a tie at the SQL boundary.
    if (rows.length > window && rows[window]!.values.updatedAt === rows[window - 1]!.values.updatedAt) return;
    // Leave room for the host to drop all equal-time predecessors without exhausting the page.
    if (rows.length > window && before !== undefined && rows[window - limit]!.values.updatedAt === before) return;
    const items = await readNavigationKeys(tx, rows.slice(0, window).map(row => row.key), true);
    return items.some(item => item.moving) ? undefined : items;
}
