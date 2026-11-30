import {createModuleLogger} from '@nestos/common';
import type {ApplicationBackend, LocalApplicationServices, RoomChange, RoomScope, RoomView} from '@nestos/app-contracts/services';
import {RoomStore, type NativeReceipt, type RoomRecord} from './store';
import {changeRoomRecord, recordVerified, settle, view} from './state';
import {executeTurn, listTargets, verifyNative} from './targets';
import {fail, findMember} from './rules';
import {prepareRoomReferences, searchRoomMentions} from './references';
import {roomErrorCode, setRoomFailure} from './turn-result';

type RoomBackend = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets' | 'roomMentions' | 'previewRoomReferences' | 'readRoom' | 'changeRoom'>>;
type Services = LocalApplicationServices;
type Worker = {controller: AbortController; work: Promise<void>; owner: RoomService};
const workersByProjects = new WeakMap<Services['projects'], Map<string, Worker>>();
const projectPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const log = createModuleLogger('room');

export class RoomService implements RoomBackend {
    private readonly workers: Map<string, Worker>;
    private disposed = false;
    constructor(private readonly services: Services) {
        this.workers = workersByProjects.get(services.projects) ?? new Map();
        workersByProjects.set(services.projects, this.workers);
    }
    async listRooms(projectId: string) {
        return (await this.store(projectId)).list(projectId);
    }
    async roomTargets(projectId: string) {
        await this.authorize(projectId);
        return listTargets(this.services, projectId);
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
        const room = await (await this.store(scope.projectId)).read(scope);
        return view(room, scope.operationId);
    }
    async changeRoom(request: RoomChange): Promise<RoomView> {
        const started = Date.now();
        let stage = 'validate';
        try {
            this.validateScope(request);
            if (this.disposed || !['save', 'send', 'pause', 'artifact', 'verify'].includes(request.kind)) fail('ROOM_REQUEST_INVALID');
            stage = 'authorize';
            const store = await this.store(request.projectId);
            stage = 'persist';
            const result = await (request.kind === 'verify' ? this.verify(store, request) : this.commit(store, request));
            log.info('room.change', {operationId: request.operationId, stage, kind: request.kind, result: 'success', durationMs: Date.now() - started});
            return result;
        } catch (error) {
            const code = roomErrorCode(error);
            log.warn('room.change', {operationId: idPattern.test(request?.operationId ?? '') ? request.operationId : undefined,
                stage, result: 'failure', code, durationMs: Date.now() - started});
            return fail(code);
        }
    }
    private async commit(store: RoomStore, request: RoomChange): Promise<RoomView> {
        const opening = request.kind === 'send' ? await this.prepareMessage(store, request) : undefined;
        if (opening?.duplicate) return view(opening.duplicate);
        let claim = false, interrupt = false;
        const room = await store.update(request, before => {
            if (this.disposed) return fail('ROOM_REQUEST_INVALID');
            const after = changeRoomRecord(request, before, opening?.targets, opening?.references);
            claim = after !== before && !before?.active && !!after.active;
            interrupt = after !== before && after.reason === 'stopping';
            return after;
        }, request.kind === 'save' && request.revision === 0);
        if (interrupt) this.workers.get(this.workerKey(request))?.controller.abort();
        if (claim) this.launch(store, request, room);
        return view(room);
    }
    private async prepareMessage(store: RoomStore, request: Extract<RoomChange, {kind: 'send'}>) {
        const room = await store.read(request);
        if (room.receipts.includes(request.operationId)) return {duplicate: room};
        if (typeof request.text !== 'string') return fail('ROOM_MESSAGE_INVALID');
        const targets = await listTargets(this.services, request.projectId);
        if (!request.text.includes('@{') && request.referenceDigest === undefined) return {targets};
        const project = await this.authorize(request.projectId);
        const references = await prepareRoomReferences(this.services, project, room, request);
        if (request.referenceDigest !== undefined && references.digest !== request.referenceDigest) return fail('ROOM_REFERENCE_CHANGED');
        return {targets, references};
    }
    private launch(store: RoomStore, scope: RoomScope, room: RoomRecord): void {
        const id = this.workerKey(scope);
        const worker: Worker = {owner: this, controller: new AbortController(), work: Promise.resolve()};
        this.workers.set(id, worker);
        worker.work = this.run(store, scope, room, worker)
            .catch(error => log.warn('room.run', {operationId: scope.operationId, result: 'failure', stage: 'persist', code: roomErrorCode(error)}))
            .finally(() => {if (this.workers.get(id) === worker) this.workers.delete(id);});
    }
    private async run(store: RoomStore, scope: RoomScope, initial: RoomRecord, worker: Worker): Promise<void> {
        let room = initial;
        while (room.active) {
            const controller = new AbortController();
            worker.controller = controller;
            const turn = {...scope, operationId: room.active.id};
            const result = await this.runTurn(store, turn, room, controller);
            room = await store.update(turn, current => settle(current ?? fail('ROOM_NOT_FOUND'), turn, result));
        }
    }
    private async runTurn(store: RoomStore, turn: RoomScope, room: RoomRecord, controller: AbortController) {
        const started = Date.now(), id = `${turn.operationId}-${room.turns + 1}`;
        const member = findMember(room.settings, room.active!.speaker);
        if (!member) return {reason: 'target-unavailable' as const, tokens: 0};
        let checking = false;
        const check = async () => {
            if (checking || controller.signal.aborted) return;
            checking = true;
            try {if ((await store.read(turn)).reason === 'stopping') controller.abort();}
            catch {controller.abort();}
            finally {checking = false;}
        };
        const timer = setInterval(() => void check(), 1000);
        try {
            await check();
            if (this.disposed || controller.signal.aborted) return {reason: 'paused' as const, tokens: 0};
            await this.authorize(turn.projectId);
            const result = await executeTurn(this.services, turn.projectId, room, member, id, controller.signal,
                receipt => this.recordNative(store, turn, receipt), room.active?.batch?.context, room.active?.references, room.active?.synthesizing);
            log.info('room.turn', {operationId: id, stage: member.target.kind, result: result.reason ?? 'success',
                code: result.code, tokens: result.tokens, durationMs: Date.now() - started});
            return result;
        } catch (error) {
            const result = setRoomFailure(error, 'failed', 0);
            log.warn('room.turn', {operationId: id, stage: 'admission', result: 'failure', code: result.code, durationMs: Date.now() - started});
            return result;
        } finally {clearInterval(timer);}
    }
    private async recordNative(store: RoomStore, scope: RoomScope, receipt: NativeReceipt): Promise<void> {
        await store.update(scope, before => {
            if (!before || before.active?.id !== scope.operationId) return fail('ROOM_CONFLICT');
            if (before.nativeReceipt?.turnId === receipt.turnId && before.nativeReceipt?.sessionId === receipt.sessionId) return before;
            return {...before, nativeReceipt: receipt, nativeSession: {profileId: receipt.profileId, sessionId: receipt.sessionId}};
        });
    }
    private async verify(store: RoomStore, scope: RoomScope): Promise<RoomView> {
        const room = await store.read(scope);
        if (room.receipts.includes(scope.operationId)) return view(room);
        if (this.workers.has(this.workerKey(scope)) || view(room).reason !== 'unverified' || !room.nativeReceipt)
            return fail('ROOM_UNVERIFIED');
        const tokens = await verifyNative(this.services, scope.projectId, room.nativeReceipt);
        return view(await store.update(scope, current => {
            if (!current || current.revision !== room.revision) return fail('ROOM_CONFLICT');
            return recordVerified(current, scope.operationId, tokens);
        }));
    }
    private workerKey(scope: RoomScope): string {
        return `${scope.projectId}/${scope.roomId}`;
    }
    private validateScope(scope: RoomScope): void {
        if (!scope || typeof scope.roomId !== 'string' || typeof scope.operationId !== 'string'
            || !idPattern.test(scope.roomId) || !idPattern.test(scope.operationId)) fail('ROOM_REQUEST_INVALID');
    }
    private async authorize(projectId: string) {
        if (typeof projectId !== 'string' || !projectPattern.test(projectId)) fail('ROOM_PROJECT_INVALID');
        return this.services.projects.get(projectId);
    }
    private async store(projectId: string): Promise<RoomStore> {
        await this.authorize(projectId);
        return this.openStore();
    }
    private async openStore(): Promise<RoomStore> {
        return new RoomStore(await this.services.vfs.openFileSystem('/'));
    }
    async dispose(): Promise<void> {
        this.disposed = true;
        const owned = [...this.workers.values()].filter(worker => worker.owner === this);
        for (const worker of owned) worker.controller.abort();
        await Promise.all(owned.map(worker => worker.work));
    }
}
