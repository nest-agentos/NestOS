import {constants} from 'node:fs';
import {lstat, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {writePrivateJSON} from '../storage/private-json';
import {bundleLimit, extensionId, ExtensionError, readBundle, sha256, type ExtensionBundle} from './bundle';
import type {HostExtensionReceipt, HostExtensionView} from '@nestos/app-contracts';

export interface ExtensionEntry {
    id: string; sha256: string; state: HostExtensionView['state']; managed: boolean; versioned?: boolean;
}
interface Approval {sha256: string; managed?: boolean}
export interface OperationRecord {fingerprint: string; receipt: HostExtensionReceipt}

export class ExtensionStorage {
    constructor(readonly root: string) {}
    async initialize() {
        await mkdir(this.root, {recursive: true, mode: 0o700});
        await Promise.all(['installed', 'approved', 'prepared', 'operations'].map(name => mkdir(join(this.root, name), {recursive: true, mode: 0o700})));
    }
    directory(id: string) {return join(this.root, 'installed', id);}
    async entries() {
        const ids = await readdir(join(this.root, 'installed'));
        const rows = await Promise.all(ids.filter(id => extensionId.safeParse(id).success).map(id => this.entry(id)));
        return rows.filter(row => row !== undefined);
    }
    async entry(id: string) {return privateRead<ExtensionEntry>(join(this.directory(id), 'entry.json'));}
    async approval(id: string, digest: string) {
        const approval = await privateRead<Approval>(join(this.root, 'approved', id + '.json'));
        if (!approval || approval.sha256 !== digest || (approval.managed !== undefined && typeof approval.managed !== 'boolean'))
            throw new ExtensionError(403, 'EXTENSION_PACKAGE_NOT_APPROVED');
        return approval;
    }
    async installed(entry: ExtensionEntry) {
        const directory = this.directory(entry.id);
        const payload = entry.versioned ? join(directory, 'versions', entry.sha256) : directory;
        const bytes = await readFile(join(payload, 'bundle.json'));
        const bundle = readBundle(bytes);
        if (sha256(bytes) !== entry.sha256 || bundle.id !== entry.id)
            throw new ExtensionError(409, 'EXTENSION_CONTENT_CHANGED');
        return bundle;
    }
    async install(bundle: ExtensionBundle, bytes: Buffer, digest: string, approval: Approval, operationId: string) {
        const stage = join(this.root, 'installed', '.stage-' + operationId);
        const entry: ExtensionEntry = {id: bundle.id, sha256: digest, managed: approval.managed ?? false, state: 'disabled'};
        await rm(stage, {recursive:true, force:true});
        await mkdir(stage, {mode: 0o700});
        try {
            await this.writeBundle(stage, bundle, bytes);
            await writePrivateJSON(join(stage, 'entry.json'), entry);
            await rename(stage, this.directory(bundle.id));
            await syncDirectory(join(this.root, 'installed'));
        } finally {await rm(stage, {recursive:true, force:true});}
        return entry;
    }
    async replace(entry: ExtensionEntry, bundle: ExtensionBundle, bytes: Buffer, digest: string, operationId: string) {
        const installed = this.directory(entry.id), versions = join(installed, 'versions');
        const stage = join(versions, '.stage-' + operationId), destination = join(versions, digest);
        await mkdir(versions, {recursive: true, mode: 0o700});
        await rm(stage, {recursive: true, force: true});
        await mkdir(stage, {mode: 0o700});
        try {
            await this.writeBundle(stage, bundle, bytes);
            await syncDirectory(stage);
            await rm(destination, {recursive: true, force: true});
            await rename(stage, destination);
            await syncDirectory(versions);
            await writePrivateJSON(join(installed, 'entry.json'), {...entry, sha256: digest, versioned: true});
        } finally {await rm(stage, {recursive: true, force: true});}
    }
    async prepareState(entry: ExtensionEntry) {
        const prepared = join(this.root, 'prepared', entry.id), target = join(this.directory(entry.id), 'state');
        const info = await lstat(prepared).catch(error => {if (error.code !== 'ENOENT') throw error;});
        if (!info) {await mkdir(target, {recursive: true, mode: 0o700}); return;}
        if (!info.isDirectory() || !privateOwner(info.uid, info.mode)) throw new ExtensionError(409, 'EXTENSION_STATE_NOT_PRIVATE');
        await rename(prepared, target);
        await Promise.all([syncDirectory(join(this.root, 'prepared')), syncDirectory(this.directory(entry.id))]);
    }
    private async writeBundle(directory: string, bundle: ExtensionBundle, bytes: Buffer) {
        await file(join(directory, 'bundle.json'), bytes);
        if (!bundle.artifacts?.length) return;
        const assets = join(directory, 'artifacts');
        await mkdir(assets, {mode: 0o700});
        for (const asset of bundle.artifacts) {
            const decoded = Buffer.from(asset.base64, 'base64');
            if (decoded.toString('base64') !== asset.base64) throw new ExtensionError(400, 'EXTENSION_ARTIFACT_INVALID');
            await file(join(assets, asset.id), decoded);
        }
        await syncDirectory(assets);
    }
    async setState(entry: ExtensionEntry, state: ExtensionEntry['state']) {
        const updated = {...entry, state};
        await writePrivateJSON(join(this.directory(entry.id), 'entry.json'), updated);
        return updated;
    }
    async remove(id: string) {
        await rm(join(this.root, 'prepared', id), {recursive: true, force:true});
        await unlink(join(this.root, 'approved', id + '.json')).catch(error => {if (error.code !== 'ENOENT') throw error;});
        await Promise.all([syncDirectory(join(this.root, 'prepared')), syncDirectory(join(this.root, 'approved'))]);
        const installed = join(this.root, 'installed'), retired = join(installed, '.retired-' + id);
        await rename(this.directory(id), retired).catch(error => {if (error.code !== 'ENOENT') throw error;});
        await syncDirectory(installed);
        await this.finishRemoval(id);
    }
    async finishRemoval(id: string) {
        await rm(join(this.root, 'installed', '.retired-' + id), {recursive: true, force: true});
        await syncDirectory(join(this.root, 'installed'));
    }
    async receipt(id: string) {return privateRead<OperationRecord>(join(this.root, 'operations', id + '.json'));}
    async record(record: OperationRecord) {await writePrivateJSON(join(this.root, 'operations', record.receipt.operationId + '.json'), record);}
}

function privateOwner(uid: number, mode: number) {return (process.getuid?.() ?? uid) === uid && (mode & 0o077) === 0;}
async function privateRead<T>(path: string): Promise<T | undefined> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {if (error.code !== 'ENOENT') throw error;});
    if (!handle) return;
    try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 4096 || !privateOwner(info.uid, info.mode)) throw new ExtensionError(409, 'EXTENSION_STATE_NOT_PRIVATE');
        return JSON.parse(await handle.readFile('utf8')) as T;
    } finally {await handle.close();}
}
async function syncDirectory(path: string) {
    const handle = await open(path, 'r');
    try {await handle.sync();} finally {await handle.close();}
}
async function file(path: string, bytes: Buffer | string) {
    if (Buffer.byteLength(bytes) > bundleLimit) throw new ExtensionError(413, 'EXTENSION_BUNDLE_TOO_LARGE');
    await writeFile(path, bytes, {flag:'wx', mode:0o600, flush:true});
}
