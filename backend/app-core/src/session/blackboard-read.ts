import type {SuperadminBlackboardDataset, SuperadminBlackboardSnapshot} from '@nestos/app-contracts/superadmin';
import {FSError} from '@nestos/vfs-core';

const encoder = new TextEncoder();
// Reserve space for the revision, offset and continuation fields.
const withinBudget = (page: unknown) => encoder.encode(JSON.stringify(page)).length <= 8192 - 128;

export function textPage(text: string, offset: number, limit: number) {
    const points = Array.from(text);
    if (offset > points.length) throw new FSError('EINVAL', 'Invalid blackboard text offset');
    let end = Math.min(offset + limit, points.length);
    while (true) {
        const page = {text: points.slice(offset, end).join(''), nextOffset: end < points.length ? end : null};
        if (withinBudget(page)) return page;
        end = offset + Math.floor((end - offset) / 2);
    }
}

function recordPage(dataset: SuperadminBlackboardDataset, offset: number, limit: number) {
    if (offset > dataset.items.length) throw new FSError('EINVAL', 'Invalid blackboard item offset');
    const items = [];
    for (const {id, title, status} of dataset.items.slice(offset, offset + Math.min(20, limit))) {
        const row = {id, title, status};
        if (!withinBudget([...items, row])) break;
        items.push(row);
    }
    const end = offset + items.length;
    return {items, nextOffset: end < dataset.items.length ? end : null};
}

function selectedText(dataset: SuperadminBlackboardDataset, itemId: unknown) {
    if (dataset.view === 'document' && itemId === undefined) return dataset.markdown ?? '';
    const item = dataset.items.find(entry => entry.id === itemId);
    if (!item) throw new FSError('ENOENT', 'Blackboard item not found');
    return item.content ?? item.subtitle ?? item.title;
}

/** Only read user-published tabs from the current session branch. */
export function blackboardPage(snapshot: SuperadminBlackboardSnapshot | undefined, args: Record<string, unknown>) {
    const dataset = snapshot?.datasets.find(entry => entry.id === args.id);
    if (!snapshot || !dataset) throw new FSError('ENOENT', 'Blackboard tab not found');
    const {revision} = snapshot;
    if (args.revision !== undefined && args.revision !== revision) throw new FSError('EINVAL', 'Blackboard changed. List tabs again.');
    const index = dataset.view !== 'document' && args.itemId === undefined;
    const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? (index ? 20 : 2048));
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096)
        throw new FSError('EINVAL', 'Invalid blackboard range');
    const page = index ? recordPage(dataset, offset, limit) : textPage(selectedText(dataset, args.itemId), offset, limit);
    return JSON.stringify({revision, offset, ...page});
}
