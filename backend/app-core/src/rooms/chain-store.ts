import {sha256HexSync} from '@nestos/common';
import type {RoomChainStage, RoomChainStagePlan, RoomChainSummary} from '@nestos/app-contracts/services';
import type {IFileSystem} from '@nestos/vfs-core';
import {fail} from './rules';

export interface ChainStageRecord extends RoomChainStage {
    roomId: string;
    operationId: string;
    approved?: boolean;
    taskId?: string;
}
export interface ChainRecord extends Omit<RoomChainSummary, 'admitted'> {
    stages: ChainStageRecord[];
    plan: RoomChainStagePlan[];
    digest: string;
    inputDigest: string;
    rootTaskId?: string;
}
export const chainUUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const chainProject = /^[a-zA-Z0-9_-]{1,128}$/;
export const digestText = (text: string) => sha256HexSync(text);
const decode = <T>(raw: string | null): T | undefined => raw === null ? undefined : JSON.parse(raw) as T;

export function chainSummary({id, title, updatedAt, stages, rootTaskId}: ChainRecord): RoomChainSummary {
    return {id, title, updatedAt, admitted: !!rootTaskId, stages: stages.map(({operationId, taskId, approved, ...stage}) =>
        stage.status === 'pending' || stage.status === 'waiting' ? {...stage, roomId: undefined} : stage)};
}

export function chainIdFor(id: string, key: string): string {
    const value = digestText(id + ':' + key);
    return [value.slice(0, 8), value.slice(8, 12), value.slice(12, 16), value.slice(16, 20), value.slice(20, 32)].join('-');
}

export class RoomChainStore {
    private readonly path: string;
    constructor(private readonly fs: IFileSystem, projectId: string) {
        if (!chainProject.test(projectId)) fail('ROOM_CHAIN_INVALID');
        this.path = `/var/lib/projects/${projectId}/room-chains.seq`;
    }
    async find(id: string): Promise<ChainRecord | undefined> {
        if (!chainUUID.test(id)) return fail('ROOM_CHAIN_INVALID');
        if (!await this.fs.driver.exists(this.path)) return;
        return decode<ChainRecord>(await this.fs.meta.seq!.getEntry(this.path, 'run:' + id));
    }
    async read(id: string): Promise<ChainRecord> {return await this.find(id) ?? fail('ROOM_CHAIN_NOT_FOUND');}
    async list(): Promise<RoomChainSummary[]> {
        if (!await this.fs.driver.exists(this.path)) return [];
        const rows: RoomChainSummary[] = [];
        await this.fs.meta.seq!.walkEntries(this.path, entry => {rows.push(JSON.parse(entry.value)); return true;}, {keyPrefix: 'summary:'});
        return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, 100);
    }
    async update(id: string, change: (before?: ChainRecord) => ChainRecord, create = false): Promise<ChainRecord> {
        if (!chainUUID.test(id)) return fail('ROOM_CHAIN_INVALID');
        if (create) await this.create(this.path, {type: 'seqfile'});
        return this.fs.meta.seq!.transaction!(async tx => {
            const before = decode<ChainRecord>(await tx.getEntry(this.path, 'run:' + id));
            const next = change(before);
            if (before === next) return next;
            next.updatedAt = Date.now();
            await tx.setEntry(this.path, 'run:' + id, JSON.stringify(next));
            await tx.setEntry(this.path, 'summary:' + id, JSON.stringify(chainSummary(next)));
            return next;
        });
    }
    async artifact(id: string, digest: string): Promise<string> {
        const bytes = await this.fs.driver.readContent(this.artifactPath(id, digest), {encoding: 'binary'});
        const text = new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes);
        return digestText(text) === digest ? text : fail('ROOM_CHAIN_ARTIFACT_CHANGED');
    }
    async writeArtifact(id: string, text: string): Promise<string> {
        const digest = digestText(text), path = this.artifactPath(id, digest);
        await this.create(path, {content: text});
        return digest;
    }
    private artifactPath(id: string, digest: string): string {
        if (!chainUUID.test(id) || !/^[a-f0-9]{64}$/.test(digest)) return fail('ROOM_CHAIN_INVALID');
        return this.path.replace(/\.seq$/, '/') + id + '/' + digest + '.md';
    }
    private async create(path: string, options: {type?: 'seqfile'; content?: string}): Promise<void> {
        const at = path.lastIndexOf('/');
        try {await this.fs.driver.createFile({parentPath: path.slice(0, at), name: path.slice(at + 1), recursive: true, overwrite: false, ...options});}
        catch (error) {if ((error as {code?: string})?.code !== 'EEXIST') throw error;}
    }
}
