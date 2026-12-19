import type {RoomReferencePreview, RoomScope, RoomSummary, RoomView} from '@nestos/app-contracts/services';
import type {IFileSystem} from '@nestos/vfs-core';
import {fail} from './rules';
import {roomArchiveSettled, type RoomArchiveRef} from './archive';
import type {RoomTurnResult} from './turn-result';
import type {WorkflowRepository,WorkflowRepositoryFactory} from './workflow-repository';
import {interactivePlan} from './workflow-discussion';
import {roomErrorCode} from './turn-result';
import {createModuleLogger,randomUUID,sha256HexSync} from '@nestos/common';

export interface RoomBatchEntry {
    id: string;
    speaker: string;
    budget: number;
}
export interface RoomBatchPlan {
    entries: RoomBatchEntry[];
    terminal?: 'budget' | 'turn-limit';
}
export interface RoomBatch {
    remaining: string[];
    context: string;
    synthesizer?: string;
    plan?: RoomBatchPlan;
    results?: Record<string, RoomTurnResult>;
    active?: string[];
}

export interface RoomRun {
    id: string;
    speaker: string;
    visited: string[];
    deadline: number;
    references?: RoomReferencePreview['items'];
    batch?: RoomBatch;
    synthesizing?: boolean;
}
export interface NativeReceipt {
    profileId: string;
    sessionId: string;
    turnId?: string;
    binding: string;
}
export interface RoomBranchState {
    id: string;
    messages: RoomView['messages'];
    artifacts: RoomView['artifacts'];
    usedTokens: number;
    turns: number;
    reason: RoomView['reason'];
    errorCode?: string;
    nativeSession?: {profileId: string; sessionId: string};
    nativeReceipt?: NativeReceipt;
    updatedAt: number;
}
export interface RoomBranchIO {
    read(branchId: string): Promise<RoomBranchState | undefined>;
    write(branchId: string, state: RoomBranchState): Promise<void>;
    remove(branchId: string): Promise<void>;
}
export interface RoomModelTask {
    id: string;
    connectionId: string;
    reserve: number;
    startedAt?: number;
    priorTokens?: number;
}
export interface RoomRecord extends RoomView {
    chainId?: string;
    workflowBranchId?: string;
    workflowTools?:readonly string[];
    workflowParticipantReads?:boolean;
    lifecycleMode?:'interactive';
    handoff?: import('@nestos/llm-context').ChatMessage;
    archive?: RoomArchiveRef;
    archivePurging?: boolean;
    active?: RoomRun;
    next?: RoomRun;
    nativeReceipt?: NativeReceipt;
    nativeDispatch?: string;
    modelTask?: RoomModelTask;
    modelTasks?: Record<string, RoomModelTask>;
    receipts: string[];
}
export interface RoomDocument {
    room:RoomRecord;
    branches:Record<string,RoomBranchState>;
    overrides?: Array<{id:string;actor:string;body:string;createdAt:number;roomBranchId?:string}>;
    purged?:true;
}

function decode<T>(raw: string | null | undefined): T | undefined {
    return raw == null ? undefined : JSON.parse(raw) as T;
}

const branchKey = (roomId: string, branchId: string): string => `branch:${roomId}:${branchId}`;

function setRoomTimes(after: RoomRecord, before?: RoomRecord): void {
    after.createdAt = before ? before.createdAt : after.createdAt ?? Date.now();
    if (!before) after.updatedAt = after.createdAt;
    else if (before.settings !== after.settings || before.messages !== after.messages ||
        before.artifacts !== after.artifacts || before.branches !== after.branches || before.activeBranchId !== after.activeBranchId) {
        after.updatedAt = Math.max(Date.now(), before.updatedAt ?? 0);
    }
}

function roomBranches(room?: RoomRecord): NonNullable<RoomSummary['branches']> {
    return (room?.branches ?? []).filter(branch => branch.id !== 'main')
        .map(({id, name, createdAt, updatedAt}) => ({id, name, createdAt, updatedAt}));
}

const log=createModuleLogger('room');
function legacyOnly(index:RoomSummary[],db?:WorkflowRepository){
    if(!index.length||!db)return index;
    const adopted=db.adoptedRooms?.(index.map(row=>row.id));
    return index.filter(row=>!(adopted?.has(row.id)??db.roomDocument(row.id)));
}

export class RoomStore {
    constructor(private readonly fs: IFileSystem,private readonly workflows?:WorkflowRepositoryFactory) {}
    async workflow(projectId:string,create=false) {
        if (!this.workflows || !create && this.workflows.exists && !await this.workflows.exists(projectId)) return;
        return this.workflows(projectId);
    }
    private path(projectId: string): string {
        return `/var/lib/projects/${projectId}/rooms.seq`;
    }
    async unmanaged(projectId:string):Promise<RoomSummary[]>{
        const path=this.path(projectId),index=await this.legacyIndex(path);
        if(!index.length)return [];
        const rows=await this.hydrateLegacy(path,index,await this.workflow(projectId));
        return rows.sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0)||a.id.localeCompare(b.id));
    }
    async list(projectId: string): Promise<RoomSummary[]> {
        const path=this.path(projectId);
        const [index,db]=await Promise.all([this.legacyIndex(path),this.workflow(projectId)]);
        const legacy=await this.hydrateLegacy(path,index,db);
        const current=db?.roomSummaries()??[],adopted=new Set(current.map(room=>room.id));
        return [...legacy.filter(room=>!adopted.has(room.id)),...current]
            .sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0)||a.id.localeCompare(b.id));
    }
    private async legacyIndex(path:string){
        if(!await this.fs.driver.exists(path))return [];
        return decode<RoomSummary[]>(await this.fs.meta.seq!.getEntry(path,'index'))??[];
    }
    private async hydrateLegacy(path:string,index:RoomSummary[],db?:WorkflowRepository){
        const visible=legacyOnly(index,db),missing=visible.filter(row=>!row.branches).map(row=>row.id);
        if(!missing.length)return visible;
        const seq=this.fs.meta.seq!,records=await seq.getEntries(path,missing);
        const updates=new Map(missing.filter(id=>records[id]).map(id=>[id,roomBranches(decode<RoomRecord>(records[id]))]));
        if(updates.size&&seq.transaction){
            const operationId=randomUUID(),start=performance.now(),stage='room.branch-index';
            try{
                const changed=await seq.transaction(async tx=>{
                    const current=decode<RoomSummary[]>(await tx.getEntry(path,'index'));
                    if(JSON.stringify(current)!==JSON.stringify(index))return false;
                    const rows=index.map(row=>updates.has(row.id)?{...row,branches:updates.get(row.id)}:row);
                    await tx.setEntry(path,'index',JSON.stringify(rows));
                    return true;
                },path);
                log.debug(stage,{operationId,stage,result:changed?'success':'superseded',count:updates.size,durationMs:performance.now()-start});
            }catch(error){log.warn(stage,{operationId,stage,result:'failure',code:roomErrorCode(error),durationMs:performance.now()-start});}
        }
        return visible.map(row=>row.branches?row:{...row,branches:updates.get(row.id)??[]});
    }
    async read({projectId, roomId}: RoomScope): Promise<RoomRecord> {
        return await this.find({projectId, roomId}) ?? fail('ROOM_NOT_FOUND');
    }
    async find({projectId, roomId}: Pick<RoomScope, 'projectId' | 'roomId'>): Promise<RoomRecord | undefined> {
        const roomData=(await this.workflow(projectId))?.roomDocument(roomId);
        if (roomData) return roomData.purged?undefined:roomData.room;
        return this.findLegacy(projectId,roomId);
    }
    private async findLegacy(projectId:string,roomId:string) {
        const path = this.path(projectId);
        if (!await this.fs.driver.exists(path)) return;
        return decode<RoomRecord>(await this.fs.meta.seq!.getEntry(path, roomId));
    }
    async readBranch(scope: RoomScope, branchId: string): Promise<RoomRecord> {
        const room = await this.read(scope);
        const activeId = room.activeBranchId ?? 'main';
        if (branchId === activeId) return room;
        if (!room.branches?.some(branch => branch.id === branchId)) return fail('ROOM_BRANCH_NOT_FOUND');
        const roomData=(await this.workflow(scope.projectId))?.roomDocument(scope.roomId);
        const state = roomData ? roomData.branches[branchId] : decode<RoomBranchState>(await this.fs.meta.seq!.getEntry(
            this.path(scope.projectId), branchKey(scope.roomId, branchId),
        ));
        return state ? branchSnapshot(room, state) : fail('ROOM_BRANCH_NOT_FOUND');
    }
    async update(scope: RoomScope, mutate: (before: RoomRecord | undefined, branches: RoomBranchIO) => RoomRecord | Promise<RoomRecord>, create = false, preserveArchive = false, actor?:string): Promise<RoomRecord> {
        const db=await this.workflow(scope.projectId);
        const roomData=db?.roomDocument(scope.roomId);
        if (roomData) return this.updateManaged(db!,scope,roomData,mutate,preserveArchive,actor);
        const path = this.path(scope.projectId);
        if (create && !await this.fs.driver.exists(path)) await this.create(path);
        if (!await this.fs.driver.exists(path)) return fail('ROOM_NOT_FOUND');
        const result = await this.fs.meta.seq!.transaction!(async tx => {
            if ((await this.workflow(scope.projectId))?.roomDocument(scope.roomId)) return fail('ROOM_CONFLICT');
            const before = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (before?.archivePurging) return fail('ROOM_ARCHIVE_PURGING');
            const io: RoomBranchIO = {
                read: async id => decode<RoomBranchState>(await tx.getEntry(path, branchKey(scope.roomId, id))),
                write: async (id, state) => tx.setEntry(path, branchKey(scope.roomId, id), JSON.stringify(state)),
                remove: async id => tx.deleteEntry(path, branchKey(scope.roomId, id)),
            };
            const after = await mutate(before, io);
            if (after === before) return after;
            if (!preserveArchive) delete after.archive;
            setRoomTimes(after, before);
            if (!after.chainId && (before?.createdAt !== after.createdAt || before?.updatedAt !== after.updatedAt || before?.settings.title !== after.settings.title
                || before?.archive !== after.archive || before?.branches !== after.branches)) {
                const index = decode<RoomSummary[]>(await tx.getEntry(path, 'index')) ?? [];
                const next = index.filter(item => item.id !== scope.roomId);
                if (next.length >= 100) fail('ROOM_COUNT_LIMIT');
                await tx.setEntry(path, 'index', JSON.stringify([...next, {
                    id: scope.roomId, title: after.settings.title, createdAt: after.createdAt, updatedAt: after.updatedAt, branches: roomBranches(after),
                    ...(after.archive ? {archivedAt: after.archive.at, archiveExpiresAt: after.archive.expiresAt} : {}),
                }]));
            }
            after.revision = (before?.revision ?? 0) + 1;
            await tx.setEntry(path, scope.roomId, JSON.stringify(after));
            return after;
        });
        return result;
    }
    private async updateManaged(db:WorkflowRepository,scope:RoomScope,initial:RoomDocument,
        mutate:Parameters<RoomStore['update']>[1],preserveArchive:boolean,actor?:string) {
        let roomData=initial;
        for (let attempt=0;attempt<12;attempt++) {
            const after=await this.updateDocument(roomData,mutate,preserveArchive);
            if (after===roomData) return after.room;
            try {
                db.writeRoomDocument(scope.roomId,roomData.room.revision,after,scope.operationId,actor);
                return after.room;
            } catch(error) {
                if (preserveArchive || (error as {code?:string}).code!=='ROOM_CONFLICT') throw error;
                roomData=db.roomDocument(scope.roomId) ?? fail('ROOM_NOT_FOUND');
            }
        }
        return fail('ROOM_CONFLICT');
    }
    private async updateDocument(roomData:RoomDocument,mutate:Parameters<RoomStore['update']>[1],preserveArchive:boolean) {
        const {room:before}=roomData;
        if (before.archivePurging) return fail('ROOM_ARCHIVE_PURGING');
        const branches={...roomData.branches};
        const after=await mutate(before,{
            read:async id=>Object.hasOwn(branches,id)?branches[id]:undefined,
            write:async(id,state)=>{branches[id]=state;},
            remove:async id=>{delete branches[id];},
        });
        if (after===before) return roomData;
        if (!preserveArchive) delete after.archive;
        setRoomTimes(after,before);
        return {...roomData,room:{...after,revision:before.revision+1},branches};
    }
    async createDiscussion(scope:RoomScope,room:RoomRecord) {
        const db=await this.workflow(scope.projectId,true) ?? fail('ROOM_EXECUTION_UNAVAILABLE');
        const existing=db.roomDocument(scope.roomId)?.room;
        if (existing?.receipts.includes(scope.operationId)) return existing;
        if (existing || await this.findLegacy(scope.projectId,scope.roomId)) return fail('ROOM_CONFLICT');
        const initial={...room,revision:1};
        setRoomTimes(initial);
        return this.enroll(db,scope,initial,{});
    }
    async adoptDiscussion(scope:RoomScope,expected?:number) {
        const db=await this.workflow(scope.projectId,true) ?? fail('ROOM_EXECUTION_UNAVAILABLE');
        if (db.roomDocument(scope.roomId)) return;
        await this.fs.meta.seq!.transaction!(async tx=>{
            if (db.roomDocument(scope.roomId)) return;
            const path=this.path(scope.projectId),room=decode<RoomRecord>(await tx.getEntry(path,scope.roomId));
            if (!room || room.chainId || room.archivePurging) return fail('ROOM_NOT_FOUND');
            if (!roomArchiveSettled(room) || expected!==undefined && room.revision!==expected) return fail('ROOM_CONFLICT');
            const branches:RoomDocument['branches']={};
            for (const branch of room.branches ?? []) {
                const state=decode<RoomBranchState>(await tx.getEntry(path,branchKey(room.id,branch.id)));
                if (state) branches[branch.id]=state;
            }
            this.enroll(db,scope,room,branches);
        });
    }
    private enroll(db:NonNullable<Awaited<ReturnType<RoomStore['workflow']>>>,scope:RoomScope,room:RoomRecord,branches:RoomDocument['branches']) {
        const owned={...room,lifecycleMode:'interactive' as const,chainId:room.id,workflowBranchId:room.id};
        const plan=interactivePlan(room.settings);
        const spent=room.usedTokens+Object.values(branches).filter(b=>b.id!==room.activeBranchId).reduce((sum,b)=>sum+b.usedTokens,0);
        db.enrollDiscussion('room:'+scope.operationId,{room:owned,branches},plan,sha256HexSync(JSON.stringify(plan)),spent);
        return owned;
    }
    async purgeArchived(scope: RoomScope, now: number, verify: (archive: RoomArchiveRef) => Promise<boolean>,
        releaseExecution: () => Promise<void>): Promise<boolean> {
        const db=await this.workflow(scope.projectId),roomData=db?.roomDocument(scope.roomId);
        if (roomData) return this.purgeDocument(db!,scope,roomData,now,verify,releaseExecution);
        const path = this.path(scope.projectId);
        if (!await this.fs.driver.exists(path)) return false;
        const claimed = await this.fs.meta.seq!.transaction!(async tx => {
            const room = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (!room?.archive || room.archive.expiresAt > now || !roomArchiveSettled(room) || !await verify(room.archive)) return;
            await tx.setEntry(path, scope.roomId, JSON.stringify({...room, archivePurging: true}));
            return room.archive.digest;
        });
        if (!claimed) return false;
        await releaseExecution();
        return this.deleteClaimed(scope, claimed, verify);
    }
    private async purgeDocument(db:WorkflowRepository,scope:RoomScope,roomData:RoomDocument,now:number,
        verify:(archive:RoomArchiveRef)=>Promise<boolean>,release:()=>Promise<void>) {
        const {room}=roomData;
        if (roomData.purged || !room.archive || room.archive.expiresAt>now || !roomArchiveSettled(room) || !await verify(room.archive)) return false;
        const claimed={...room,archivePurging:true,revision:room.revision+1};
        db.writeRoomDocument(room.id,room.revision,{...roomData,room:claimed},scope.operationId);
        await release();
        if (!await verify(room.archive)) return false;
        const removed={...claimed,messages:[],artifacts:[],branches:[],receipts:[],revision:claimed.revision+1};
        db.writeRoomDocument(room.id,claimed.revision,{room:removed,branches:{},purged:true},scope.operationId);
        return true;
    }
    private async deleteClaimed(scope: RoomScope, digest: string, verify: (archive: RoomArchiveRef) => Promise<boolean>): Promise<boolean> {
        const path = this.path(scope.projectId);
        return this.fs.meta.seq!.transaction!(async tx => {
            const room = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (!room?.archivePurging || room.archive?.digest !== digest || !await verify(room.archive)) return false;
            const branchIds = room.branches?.map(branch => branch.id) ?? [];
            for (const id of branchIds) await tx.deleteEntry(path, branchKey(scope.roomId, id));
            await tx.deleteEntry(path, scope.roomId);
            const index = decode<RoomSummary[]>(await tx.getEntry(path, 'index')) ?? [];
            await tx.setEntry(path, 'index', JSON.stringify(index.filter(item => item.id !== scope.roomId)));
            return true;
        });
    }
    private async create(path: string): Promise<void> {
        try {
            await this.fs.driver.createFile({parentPath: path.slice(0, path.lastIndexOf('/')), name: 'rooms.seq', type: 'seqfile', recursive: true, overwrite: false});
        } catch (error) {
            if ((error as {code?: string}).code !== 'EEXIST') throw error;
        }
    }
}

function branchSnapshot(room: RoomRecord, state: RoomBranchState): RoomRecord {
    return {...room, activeBranchId: state.id, messages: state.messages, artifacts: state.artifacts,
        usedTokens: state.usedTokens, turns: state.turns, reason: state.reason, updatedAt: state.updatedAt,
        errorCode: state.errorCode, nativeSession: state.nativeSession, nativeReceipt: state.nativeReceipt,
        active: undefined, next: undefined, speaker: undefined, modelTask: undefined, modelTasks: undefined,
        nativeDispatch: undefined};
}
