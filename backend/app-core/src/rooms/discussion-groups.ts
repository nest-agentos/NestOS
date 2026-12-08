import {DISCUSSION_BUILTINS} from '@nestos/app-contracts';
import type {DiscussionGroup, DiscussionGroupChange, DiscussionGroupEntry, DiscussionGroupsRead, DiscussionGroupsView, DiscussionGroupSummary, DiscussionGroupVersion} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {IVFSManager, ISeqFileReadTransaction, ISeqFileTransaction} from '@nestos/vfs-core';
import {fail, normalizeSettings} from './rules';
import {roomErrorCode} from './turn-result';
import {icDemoGroups, orderDemoGroups} from '../presets/swarm-demo-groups';

const path = '/var/lib/discussion-groups.seq';
const log = createModuleLogger('discussion-groups');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const builtins = new Set<string>(DISCUSSION_BUILTINS);
const demoIds = new Set([...icDemoGroups, ...orderDemoGroups].map(group => group.id));
const managed = (id: string) => builtins.has(id) || demoIds.has(id);
const validId = (value: unknown): value is string => typeof value === 'string' && (uuid.test(value) || managed(value));
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const groupKey = (id: string) => `group:${id}`;
const versionsKey = (id: string) => `history:${id}`;
const snapshotKey = (id: string, version: number) => `snapshot:${id}:${version}`;
const decode = <T>(raw: string | null): T | undefined => raw === null ? undefined : JSON.parse(raw) as T;
interface Receipt {entry: DiscussionGroupEntry; kind: DiscussionGroupChange['kind']; revision: number; version?: number}

function normalizeGroup(group: DiscussionGroup): DiscussionGroup {
    if (!group?.settings || !Array.isArray(group.roles)) return fail('ROOM_GROUP_INVALID');
    const target = {kind: 'connection' as const, id: 'template'};
    const {title, members, ...settings} = normalizeSettings({...group.settings, title: group.name,
        members: group.roles.map(role => ({...role, target}))});
    return {name: title, settings, roles: members.map(({target: _target, modelId: _model, reasoningEffort: _effort, ...role}) => role)};
}

async function index(tx: ISeqFileReadTransaction): Promise<DiscussionGroupSummary[]> {
    return decode<DiscussionGroupSummary[]>(await tx.getEntry(path, 'index')) ?? [];
}

async function catalog(tx: ISeqFileReadTransaction): Promise<DiscussionGroupEntry[]> {
    const keys = (await index(tx)).filter(item => item.name !== null).map(item => groupKey(item.id));
    if (!keys.length) return [];
    const rows = await tx.getEntries(path, keys);
    return keys.map(key => decode<DiscussionGroupEntry>(rows[key] ?? null) ?? fail('ROOM_GROUP_UNAVAILABLE'));
}

async function history(tx: ISeqFileReadTransaction, id: string): Promise<DiscussionGroupVersion[]> {
    return decode<DiscussionGroupVersion[]>(await tx.getEntry(path, versionsKey(id))) ?? [];
}

async function snapshot(tx: ISeqFileReadTransaction, id: string, version: number): Promise<DiscussionGroup | null> {
    const raw = await tx.getEntry(path, snapshotKey(id, version));
    if (raw === null) return fail('ROOM_GROUP_VERSION_MISSING');
    return JSON.parse(raw) as DiscussionGroup | null;
}

function requireGroup(id: string, entry?: DiscussionGroupEntry): DiscussionGroupEntry {
    return entry ?? (builtins.has(id) ? {id, revision: 0, group: null} : fail('ROOM_GROUP_MISSING'));
}

async function readView(request: DiscussionGroupsRead, tx?: ISeqFileReadTransaction): Promise<DiscussionGroupsView> {
    if (request.kind === 'catalog') return {kind: 'catalog', entries: tx ? await catalog(tx) : []};
    if (request.kind === 'index') return {kind: 'index', groups: tx ? await index(tx) : []};
    if (request.kind !== 'history' || !validId(request.id) || (request.version !== undefined && !revision(request.version))) {
        return fail('ROOM_GROUP_INVALID');
    }
    const entry = requireGroup(request.id, tx ? decode<DiscussionGroupEntry>(await tx.getEntry(path, groupKey(request.id))) : undefined);
    const versions = tx ? await history(tx, request.id) : [];
    if (request.version === undefined) return {kind: 'history', entry, versions};
    if (!tx) return fail('ROOM_GROUP_VERSION_MISSING');
    return {kind: 'history', entry, versions, previous: await snapshot(tx, request.id, request.version)};
}

async function remember(tx: ISeqFileTransaction, entry: DiscussionGroupEntry): Promise<void> {
    const {id, revision, group} = entry;
    const versions = await history(tx, id);
    const [retained, expired] = [versions.slice(0, 19), versions.slice(19)];
    await tx.setEntry(path, snapshotKey(id, revision), JSON.stringify(group));
    await tx.setEntry(path, versionsKey(id), JSON.stringify([{revision, savedAt: Date.now(), isDefault: group === null}, ...retained]));
    for (const item of expired) await tx.deleteEntry(path, snapshotKey(id, item.revision));
}

async function resolveChange(tx: ISeqFileTransaction, change: DiscussionGroupChange): Promise<DiscussionGroup | null> {
    if (change.kind === 'save') return change.group;
    if (change.kind === 'restore' && revision(change.version)) return snapshot(tx, change.id, change.version);
    if (change.kind === 'reset' && builtins.has(change.id)) return null;
    return fail('ROOM_GROUP_INVALID');
}

async function commit(tx: ISeqFileTransaction, change: DiscussionGroupChange): Promise<DiscussionGroupEntry> {
    const receipt = decode<Receipt>(await tx.getEntry(path, `receipt:${change.operationId}`));
    if (receipt) return replay(receipt, change);
    const existing = decode<DiscussionGroupEntry>(await tx.getEntry(path, groupKey(change.id)));
    const before = !existing && change.kind === 'save' ? undefined : requireGroup(change.id, existing);
    if ((before?.revision ?? 0) !== change.revision) return fail('ROOM_GROUP_CONFLICT');
    const entries = await index(tx);
    if (!existing && !managed(change.id) && entries.filter(item => !managed(item.id)).length >= 16) return fail('ROOM_GROUP_LIMIT');
    const group = await resolveChange(tx, change);
    if (before && sameGroup(before.group, group)) return writeReceipt(tx, change, before);
    if (before || builtins.has(change.id)) await remember(tx, before ?? {id: change.id, revision: 0, group: null});
    const after = {id: change.id, revision: change.revision + 1, group};
    await tx.setEntry(path, groupKey(change.id), JSON.stringify(after));
    await tx.setEntry(path, 'index', JSON.stringify([...entries.filter(item => item.id !== change.id), {id: after.id, name: group?.name ?? null}]));
    return writeReceipt(tx, change, after);
}

function replay(receipt: Receipt, change: DiscussionGroupChange): DiscussionGroupEntry {
    if (receipt.entry.id !== change.id || receipt.kind !== change.kind || receipt.revision !== change.revision
        || (change.kind === 'restore' && receipt.version !== change.version)
        || (change.kind === 'save' && !sameGroup(receipt.entry.group, change.group))) return fail('ROOM_GROUP_CONFLICT');
    return receipt.entry;
}

function sameGroup(a: DiscussionGroup | null, b: DiscussionGroup | null): boolean {return JSON.stringify(a) === JSON.stringify(b);}

async function writeReceipt(tx: ISeqFileTransaction, change: DiscussionGroupChange, entry: DiscussionGroupEntry): Promise<DiscussionGroupEntry> {
    const receipts = decode<string[]>(await tx.getEntry(path, 'receipts')) ?? [];
    for (const id of receipts.slice(0, Math.max(0, receipts.length - 63))) await tx.deleteEntry(path, `receipt:${id}`);
    await tx.setEntry(path, 'receipts', JSON.stringify([...receipts.slice(-63), change.operationId]));
    const receipt: Receipt = {entry, kind: change.kind, revision: change.revision, ...(change.kind === 'restore' && {version: change.version})};
    await tx.setEntry(path, `receipt:${change.operationId}`, JSON.stringify(receipt));
    return entry;
}

export function discussionGroups(vfs: IVFSManager, request: DiscussionGroupsRead): Promise<DiscussionGroupsView> {
    return logged(request?.operationId, 'read', async () => {
        const fs = await vfs.openFileSystem('/');
        if (!await fs.driver.exists(path)) return readView(request);
        if (!fs.meta.seq?.readTransaction) return fail('ROOM_GROUP_UNAVAILABLE');
        return fs.meta.seq.readTransaction(tx => readView(request, tx), path);
    });
}

export function changeDiscussionGroup(vfs: IVFSManager, change: DiscussionGroupChange): Promise<DiscussionGroupEntry> {
    const stage = change?.kind === 'restore' || change?.kind === 'reset' ? change.kind : 'save';
    return logged(change?.operationId, stage, async () => {
        if (!validId(change.id) || !revision(change.revision) || !validChange(change)) return fail('ROOM_GROUP_INVALID');
        const checked = change.kind === 'save' ? {...change, group: normalizeGroup(change.group)} : change;
        return writeGroups(vfs, tx => commit(tx, checked));
    });
}

export function restoreDiscussionPresets(vfs: IVFSManager, operationId: string, presets?: readonly {id: string; group: DiscussionGroup}[]) {
    const defaults = (presets ?? [...icDemoGroups, ...orderDemoGroups]).map(({id, group}) => ({id, group: normalizeGroup(group)}));
    const targets = presets ? defaults : [...DISCUSSION_BUILTINS.map(id => ({id, group: null})), ...defaults];
    return logged(operationId, 'factory-restore', () => writeGroups(vfs, async tx => {
        let changed = false;
        for (const {id, group} of targets) {
            const entry = decode<DiscussionGroupEntry>(await tx.getEntry(path, groupKey(id)));
            if (!presets && group && !entry?.group) continue;
            if (sameGroup(entry?.group ?? null, group)) continue;
            const base = {id, revision: entry?.revision ?? 0, operationId: randomUUID()};
            await commit(tx, group ? {...base, kind: 'save', group} : {...base, kind: 'reset'});
            changed = true;
        }
        return changed;
    }));
}

async function writeGroups<T>(vfs: IVFSManager, operation: (tx: ISeqFileTransaction) => Promise<T>): Promise<T> {
    const fs = await vfs.openFileSystem('/');
    const transaction = fs.meta.seq?.transaction?.bind(fs.meta.seq);
    if (!transaction) return fail('ROOM_GROUP_UNAVAILABLE');
    if (!await fs.driver.exists(path)) await fs.driver.createFile({parentPath: '/var/lib', name: 'discussion-groups.seq',
        type: 'seqfile', recursive: true, overwrite: false}).catch(error => {
        if ((error as {code?: string})?.code !== 'EEXIST') throw error;
    });
    return transaction(operation);
}

function validChange(change: DiscussionGroupChange): boolean {
    if (change.kind === 'save') return !!change.group;
    if (change.kind === 'reset') return builtins.has(change.id);
    return change.kind === 'restore' && revision(change.version);
}

async function logged<T>(operationId: unknown, stage: string, operation: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const id = typeof operationId === 'string' && uuid.test(operationId) ? operationId : undefined;
    const details = () => ({operationId: id, stage, durationMs: Math.round(performance.now() - started)});
    try {
        if (!id) return fail('ROOM_GROUP_INVALID');
        const result = await operation();
        log.info('discussion-groups', {...details(), result: 'success'});
        return result;
    } catch (error) {
        log.warn('discussion-groups', {...details(), result: 'failure', code: roomErrorCode(error)});
        throw error;
    }
}
