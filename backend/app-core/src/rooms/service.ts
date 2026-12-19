import {createModuleLogger} from '@nestos/common';
import type {ApplicationBackend, LocalApplicationServices, RoomChange, RoomScope, RoomView} from '@nestos/app-contracts/services';
import {RoomStore} from './store';
import {changeRoomArchive} from './archive';
import {roomSummaries} from './summaries';
import {changeRoomRecord, effectiveReason, recordVerified, view} from './state';
import {applyBranchChange, isBranchChange} from './branches';
import {listTargets, verifyNative} from './targets';
import {fail} from './rules';
import {prepareRoomReferences, searchRoomMentions} from './references';
import {roomErrorCode} from './turn-result';
import {roomArchiveSettled} from './archive';
import type {WorkflowRepositoryFactory} from './workflow-repository';
import type {RoomSpeech} from './speech';

type RoomBackend = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets' | 'roomMentions' | 'previewRoomReferences' | 'readRoom' | 'changeRoom'>>;
type Services = LocalApplicationServices;
export interface RoomWorkflowAccess {
    repository:WorkflowRepositoryFactory;
    authorize(projectId:string):Promise<void>;
    authorizeRead(projectId:string):Promise<void>;
    actor:string;
    changed?(scope:RoomScope,index:boolean):void;
}
const projectPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const branchPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const allowedKinds = new Set([
    'save', 'send', 'continue', 'summarize', 'pause', 'artifact', 'verify', 'archive', 'unarchive',
    'branch.create', 'branch.switch', 'branch.rename', 'branch.delete',
]);
const log = createModuleLogger('room');

export class RoomService implements RoomBackend {
    private disposed = false;
    constructor(private readonly services: Services,private readonly workflows?:RoomWorkflowAccess,private readonly speech?:RoomSpeech, private readonly requireAccess?: () => void) {}
    async listRooms(projectId: string, selection?:'unmanaged') {
        const store=await this.store(projectId);
        return roomSummaries(selection==='unmanaged'?{list:id=>store.unmanaged(id)}:store,this.services.kernel.kernel,projectId);
    }
    async roomTargets(projectId: string) {
        await this.authorize(projectId);
        return listTargets(this.services, projectId, true);
    }
    async roomMentions(request: RoomScope & {query: string}) {
        this.validateScope(request);
        const project = await this.authorize(request.projectId);
        const room = await (await this.openStore()).read(request);
        return searchRoomMentions(this.services, project, room, request.query);
    }
    async previewRoomReferences(request: RoomScope & {text: string}) {
        this.validateScope(request);
        const project = await this.authorize(request.projectId);
        const room = await (await this.openStore()).read(request);
        return prepareRoomReferences(this.services, project, room, request);
    }
    async readRoom(scope: RoomScope): Promise<RoomView> {
        this.validateScope(scope);
        await this.workflows?.authorizeRead(scope.projectId);
        const store = await this.store(scope.projectId);
        const room = scope.branchId ? await store.readBranch(scope, scope.branchId) : await store.read(scope);
        const result=view(room,scope.operationId);
        const liveMessages=result.reason==='running' && !scope.branchId ? this.speech?.live(scope,room) : undefined;
        return this.present(store,scope,{...result,...(liveMessages?.length && {liveMessages})});
    }
    async changeRoom(request: RoomChange): Promise<RoomView> {
        const started = Date.now();
        let stage = 'validate';
        try {
            this.validateScope(request);
            if (this.disposed || !allowedKinds.has(request.kind)) fail('ROOM_REQUEST_INVALID');
            stage = 'authorize';
            const store = await this.store(request.projectId);
            stage = 'persist';
            const result = await this.applyRequest(store, request);
            log.info('room.change', {operationId: request.operationId, stage, kind: request.kind, result: 'success', durationMs: Date.now() - started});
            const index=['save','archive','unarchive','branch.create','branch.delete','branch.rename','branch.switch'].includes(request.kind);
            this.workflows?.changed?.(request,index);
            return this.present(store,request,result);
        } catch (error) {
            const code = roomErrorCode(error);
            log.warn('room.change', {operationId: idPattern.test(request?.operationId ?? '') ? request.operationId : undefined,
                stage, result: 'failure', code, durationMs: Date.now() - started});
            return fail(code);
        }
    }
    private async applyRequest(store: RoomStore, request: RoomChange): Promise<RoomView> {
        if (request.kind==='save' && request.revision===0 && this.workflows) {
            await this.workflows.authorize(request.projectId);
            return view(await store.createDiscussion(request,changeRoomRecord(request)));
        }
        const room=await store.find(request);
        if (room?.chainId && room.lifecycleMode!=='interactive') return fail('ROOM_CHAIN_MANAGED');
        if (this.workflows && room?.lifecycleMode==='interactive') await this.workflows.authorize(request.projectId);
        if (this.workflows && room && !room.chainId && !room.archive && roomArchiveSettled(room)
            && ['send','save','continue','summarize','artifact'].includes(request.kind)) {
            await this.workflows.authorize(request.projectId);
            await store.adoptDiscussion(request,room.revision);
        }
        if (request.kind === 'archive' || request.kind === 'unarchive') {
            const files = this.services.sessionArchiveFiles ?? fail('ROOM_ARCHIVE_UNAVAILABLE');
            return view(await changeRoomArchive(store, request, files, request.kind === 'archive'));
        }
        return request.kind === 'verify' ? this.verify(store, request) : this.commit(store, request);
    }
    private async commit(store: RoomStore, request: RoomChange): Promise<RoomView> {
        if (isBranchChange(request)) {
            const room = await store.update(request, (before, io) => {
                if (this.disposed) return fail('ROOM_REQUEST_INVALID');
                if (!before) return fail('ROOM_NOT_FOUND');
                return applyBranchChange(request, before, io, effectiveReason(before));
            });
            return view(room);
        }
        const startsExecution = request.kind === 'send' || request.kind === 'continue' || request.kind === 'summarize';
        const opening = startsExecution ? await this.prepareExecution(store, request) : undefined;
        if (opening?.duplicate) return view(opening.duplicate);
        if (startsExecution) {
            if (opening?.archived) await store.update(request, room => {
                if (!room) return fail('ROOM_NOT_FOUND');
                return room.archive ? {...room, archive: undefined} : room;
            });
            const execution = this.services.roomExecution ?? fail('ROOM_EXECUTION_UNAVAILABLE');
            await execution.admit({projectId: request.projectId, roomId: request.roomId, operationId: request.operationId});
        }
        const room = await store.update(request, before => {
            if (this.disposed) return fail('ROOM_REQUEST_INVALID');
            return changeRoomRecord(request, before, opening?.targets, opening?.references);
        }, request.kind === 'save' && request.revision === 0,false,this.workflows?.actor);
        return view(room);
    }
    private async present(store:RoomStore,scope:RoomScope,room:RoomView):Promise<RoomView> {
        const db=await store.workflow(scope.projectId);
        const workflow=db?.roomLink(scope.roomId);
        const structuredBoard=workflow?.lifecycleMode==='interactive' && !scope.branchId
            ? db?.board.read(workflow.invocationId).filter(row=>row.entry.provenance.nodeId!=='$input' &&
                row.entry.status!=='invalidated').map(({entry:{entryId,title,kind,status,body}})=>({
                    entryId,title,kind,status,body:body.slice(0,1024),...(body.length>1024?{truncated:true}:{}),
                })):undefined;
        return {...room,...(workflow?{workflow,structuredBoard}:{}),archiveAvailable:!!this.services.sessionArchiveFiles &&
            (!workflow || workflow.lifecycleMode==='interactive' && !workflow.snapshotId)};
    }
    private async prepareExecution(store: RoomStore, request: Extract<RoomChange, {kind: 'send' | 'continue' | 'summarize'}>) {
        const room = await store.read(request);
        if (room.receipts.includes(request.operationId)) return {duplicate: room};
        const targets = await listTargets(this.services, request.projectId);
        if (request.kind !== 'send') {
            changeRoomRecord(request, room, targets);
            return {targets, archived: Boolean(room.archive)};
        }
        if (typeof request.text !== 'string') return fail('ROOM_MESSAGE_INVALID');
        if (!request.text.includes('@{') && request.referenceDigest === undefined) {
            changeRoomRecord(request, room, targets);
            return {targets, archived: Boolean(room.archive)};
        }
        const project = await this.authorize(request.projectId);
        const references = await prepareRoomReferences(this.services, project, room, request);
        if (request.referenceDigest !== undefined && references.digest !== request.referenceDigest) return fail('ROOM_REFERENCE_CHANGED');
        changeRoomRecord(request, room, targets, references);
        return {targets, references, archived: Boolean(room.archive)};
    }
    private async verify(store: RoomStore, scope: RoomScope): Promise<RoomView> {
        const room = await store.read(scope);
        if (room.receipts.includes(scope.operationId)) return view(room);
        const legacyInterrupted = !room.nativeDispatch && view(room).reason === 'unverified';
        if (!room.nativeReceipt || (room.reason !== 'unverified' && !legacyInterrupted))
            return fail('ROOM_UNVERIFIED');
        const tokens = await verifyNative(this.services, scope.projectId, room.nativeReceipt);
        return view(await store.update(scope, current => {
            if (!current || current.revision !== room.revision) return fail('ROOM_CONFLICT');
            return recordVerified(current, scope.operationId, tokens);
        }));
    }
    private validateScope(scope: RoomScope): void {
        if (!scope || typeof scope.roomId !== 'string' || typeof scope.operationId !== 'string'
            || !idPattern.test(scope.roomId) || !idPattern.test(scope.operationId)
            || scope.branchId !== undefined && (typeof scope.branchId !== 'string' || !branchPattern.test(scope.branchId)))
            fail('ROOM_REQUEST_INVALID');
    }
    private async authorize(projectId: string) {
        this.requireAccess?.();
        if (typeof projectId !== 'string' || !projectPattern.test(projectId)) fail('ROOM_PROJECT_INVALID');
        return this.services.projects.get(projectId);
    }
    private async store(projectId: string): Promise<RoomStore> {
        await this.authorize(projectId);
        return this.openStore();
    }
    private async openStore(): Promise<RoomStore> {
        return new RoomStore(await this.services.vfs.openFileSystem('/'),this.workflows?.repository);
    }
    dispose(): void {this.disposed = true;}
}
