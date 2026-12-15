import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {randomUUID, sha256HexSync} from '@nestos/common';
import type {SessionArchiveFiles} from '@nestos/app-contracts/services';
import {createApplicationRuntime} from '../src/runtime/create-application-runtime';
import {createDefaultSuperadminHostPort} from '../src/superadmin/host-port';
import {checkResourceGrant, invokeResource} from '../src/resource-gateway/gateway';
import {operationKey} from '../src/resource-gateway/state';
import type {ResourceContext} from '../src/resource-gateway/contracts';
import {RoomStore} from '../src/rooms/store';
import {archiveActions, archiveTarget} from '../src/superadmin/resource-archive';
import {bindLocalApplicationServices} from '../src/host/application-services';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of cleanup.splice(0)) await close();});
const scopes = ['session.read', 'session.catalog.read', 'session.archive.propose', 'swarm.read', 'swarm.archive.propose'];
const call = (ctx: ResourceContext, name: string, args: Record<string, unknown>) =>
    invokeResource(ctx, operationKey(ctx, args.operationId), name, args) as Promise<any>;

async function fixture() {
    const backend = new MemoryBackend();
    await backend.init();
    const verifyDelegation = vi.fn(async () => {}), recordAudit = vi.fn(async () => {});
    const superadminHost = {...createDefaultSuperadminHostPort(), verifyDelegation, recordAudit};
    const write = vi.fn<SessionArchiveFiles['write']>(async (_id, yaml) => ({filename: 'file.yaml', digest: sha256HexSync(yaml)}));
    const workflowRepository = Object.assign(async () => {throw Error('Unexpected workflow creation');}, {exists: async () => false});
    const runtime = await createApplicationRuntime({backend, superadminHost, workflowRepository, ownerKind: 'tauri',
        digitalTwinAutoStart: false, sessionArchiveFiles: {write, verify: async () => true}});
    cleanup.push(() => runtime.dispose());
    const service = runtime.superadmin!;
    await service.workbenchProject();
    const {sessionId} = await service.createSessionDraft({title: 'Supervisor'});
    const {sessionId: target} = await service.createSessionDraft({title: 'Selected'});
    const ctx: ResourceContext = {runtime, userId: 'admin', grantId: 'grant', clientId: 'client', sessionId, branch: 'main',
        scopes, revision: 0, signal: new AbortController().signal, require: () => {},
        verify: async () => {await checkResourceGrant(runtime, 'admin', sessionId, 'main', scopes);}};
    const approve = async (requestId: string) => {
        const record = (await service.getConfirmation(requestId))!;
        return service.confirmAction({requestId, expectedDigest: record.digest});
    };
    const actions = archiveActions(service, {projects: runtime.projects, sessionRepository: runtime.sessionRepository,
        localServices: () => bindLocalApplicationServices(runtime)});
    return {runtime, service, ctx, target, approve, write, verifyDelegation, actions};
}

async function createRoom(ctx: ResourceContext, projectId = 'root') {
    const scope = {projectId, roomId: randomUUID(), operationId: randomUUID()};
    const store = new RoomStore(await ctx.runtime.vfs.openFileSystem('/'));
    await store.update(scope, () => ({id: scope.roomId, revision: 0, createdAt: Date.now(), reason: 'ready',
        settings: {title: 'Planning', rules: 'Private instructions', members: [], maxTurns: 8, tokenBudget: 4000},
        activeBranchId: 'main', receipts: [], messages: [{id: 'u', speaker: 'user', text: 'Secret message'}],
        artifacts: [], usedTokens: 0, turns: 1}), true);
    return {scope, store, path: '/swarms/' + scope.roomId + '.json'};
}

it('refuses a delegated approval after the stored target label was substituted',async()=>{
    const {ctx,service,target,approve,write}=await fixture();
    const {requestId}=await call(ctx,'fs_archive',{operationId:'preview',path:'/sessions/'+target});
    await service.store.updateConfirmation(requestId,row=>({
        ...row!,items:row!.items.map(item=>({...item,targetTitle:'A different session'})),
    }));
    await expect(approve(requestId)).rejects.toMatchObject({code:'ECONFLICT'});
    expect(write).not.toHaveBeenCalled();
    expect((await service.store.getSession(target))?.archivedAt).toBeUndefined();
});

it('archives and restores a single management session through the real gateway with a durable receipt', async () => {
    const {ctx, service, target, approve, write, actions} = await fixture();
    const path = '/sessions/' + target, input = {operationId: 'archive', path};
    const {requestId} = await call(ctx, 'fs_archive', input);
    const proposal = (await service.getConfirmation(requestId))!;
    expect(proposal.items[0]).toMatchObject({target: {id: target, parentId: ctx.sessionId}, targetTitle: 'Selected'});
    expect(write).not.toHaveBeenCalled();
    expect((await approve(requestId)).status).toBe('succeeded');
    expect(await call(ctx, 'fs_archive', input)).toMatchObject({requestId, status: 'succeeded'});
    expect((await approve(requestId)).status).toBe('succeeded');
    expect(write).toHaveBeenCalledTimes(1);
    const list = await call(ctx, 'fs_list', {path: '/sessions', view: 'archived'});
    expect(list.items).toMatchObject([{id: target, archived: true}]);
    expect(JSON.stringify(list)).not.toMatch(/workflowEpoch|archiveOperationId|ownerId/);
    expect(await actions[0].reconcile!(proposal, proposal.items[0])).toMatchObject({status: 'succeeded'});
    expect(await actions[0].reconcile!(proposal, {...proposal.items[0], operationId: randomUUID()})).toBeUndefined();
    const restore = await call(ctx, 'fs_restore', {operationId: 'restore', path});
    expect((await approve(restore.requestId)).status).toBe('succeeded');
    expect((await service.openSession(target)).archivedAt).toBeUndefined();
    expect((await service.openSession(ctx.sessionId)).archivedAt).toBeUndefined();
}, 30000);

it('excludes analysis children and other users and never archives the supervisor or its ancestors', async () => {
    const {ctx, runtime, service, target, write} = await fixture();
    await runtime.sessionRepository.updateManifest(ctx.sessionId, {parentSessionId: target});
    for (const id of [ctx.sessionId, target]) {
        await expect(call(ctx, 'fs_archive', {path: '/sessions/' + id, operationId: id})).rejects.toThrow();
    }
    const original = (await service.store.getSession(target))!;
    for (const altered of [{...original, analysisOnly: true as const}, {...original, ownerId: 'other'}]) {
        await service.store.saveSession(altered);
        expect((await call(ctx, 'fs_list', {path: '/sessions'})).items.map((row: {id: string}) => row.id)).toEqual([ctx.sessionId]);
        await expect(archiveTarget(service, 'session', ctx.sessionId, target, true)).rejects.toMatchObject({code: 'EACCES'});
    }
    expect(write).not.toHaveBeenCalled();
}, 30000);

it('rejects stale approvals and rechecks the delegation before the archive file write', async () => {
    const {ctx, service, target, approve, verifyDelegation, write} = await fixture();
    const path = '/sessions/' + target;
    const stale = await call(ctx, 'fs_archive', {operationId: 'stale', path});
    await service.renameSession(target, 'Changed');
    expect((await approve(stale.requestId)).status).toBe('conflict');
    const pending = await call(ctx, 'fs_archive', {operationId: 'revoke', path});
    const check = vi.spyOn(service.confirmation, 'verifyDelegatedWrite');
    verifyDelegation.mockImplementation(async () => {if (check.mock.calls.length) throw Error('Revoked');});
    const result = await approve(pending.requestId);
    expect(result.items[0]).toMatchObject({status: 'failed', code: 'MCP_DELEGATION_DENIED'});
    expect(write).not.toHaveBeenCalled();
    expect((await service.openSession(target)).archivedAt).toBeUndefined();
}, 30000);

it('uses the same project room API, checks accepted operation IDs, supports restore and keeps discussion text private', async () => {
    const {ctx, service, approve, actions, write} = await fixture();
    const {path, scope} = await createRoom(ctx);
    const foreign = await createRoom(ctx, 'other');
    await expect(call(ctx, 'fs_archive', {operationId: 'foreign', path: foreign.path})).rejects.toThrow();
    const {requestId} = await call(ctx, 'fs_archive', {operationId: 'room-archive', path});
    const record = (await service.getConfirmation(requestId))!;
    expect(record.items[0]).toMatchObject({targetTitle: 'Planning', target: {id: scope.roomId}});
    expect((await approve(requestId)).status).toBe('succeeded');
    const listing = await call(ctx, 'fs_list', {path: '/swarms', view: 'archived'});
    expect(listing.items).toMatchObject([{id: scope.roomId, archived: true}]);
    expect(JSON.stringify([record, listing])).not.toMatch(/Private instructions|Secret message/);
    expect(await actions[1].reconcile!(record, record.items[0])).toMatchObject({status: 'succeeded'});
    expect(await actions[1].reconcile!(record, {...record.items[0], operationId: randomUUID()})).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    const restore = await call(ctx, 'fs_restore', {operationId: 'room-restore', path});
    expect((await approve(restore.requestId)).status).toBe('succeeded');
    expect((await ctx.runtime.roomBackend!.readRoom!(scope)).archivedAt).toBeUndefined();
}, 30000);

it('rejects a concurrent swarm update inside the room transaction', async () => {
    const {ctx, approve, write} = await fixture();
    const {path, scope, store} = await createRoom(ctx);
    const {requestId} = await call(ctx, 'fs_archive', {operationId: 'room-archive', path});
    const backend = ctx.runtime.roomBackend!, change = backend.changeRoom!;
    vi.spyOn(backend, 'changeRoom').mockImplementationOnce(async request => {
        await store.update(scope, row => ({...row!, turns: row!.turns + 1}));
        return change(request);
    });
    expect((await approve(requestId)).status).toBe('conflict');
    expect((await store.read(scope)).archive).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
}, 30000);

it.each(['busy', 'lost reply', 'uncertain'])('reconciles the original room operation without a second mutation on %s', async mode => {
    const {ctx, approve, write} = await fixture();
    const {path} = await createRoom(ctx);
    const {requestId} = await call(ctx, 'fs_archive', {operationId: 'room-archive', path});
    const backend = ctx.runtime.roomBackend!, change = backend.changeRoom!;
    const attempt = vi.spyOn(backend, 'changeRoom').mockImplementationOnce(async request => {
        if (mode === 'lost reply') await change(request);
        throw Object.assign(Error('Unavailable'), {code: mode === 'busy' ? 'ROOM_BUSY' : 'EIO'});
    });
    const result = await approve(requestId);
    if (mode === 'busy') expect(result.items[0]).toMatchObject({status: 'failed', code: 'ROOM_BUSY'});
    if (mode === 'lost reply') expect(result.items[0].status).toBe('succeeded');
    if (mode === 'uncertain') expect(result.items[0].status).toBe('unknown');
    expect(await approve(requestId)).toEqual(result);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(mode === 'lost reply' ? 1 : 0);
}, 30000);
