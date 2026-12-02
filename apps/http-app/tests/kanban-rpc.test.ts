import {expect, it, vi} from 'vitest';
import {createApplicationRuntime} from '@nestos/app-core';
import {openApplicationView} from '@nestos/app-core/host';
import {MemoryBackend} from '@nestos/vfs-core';
import {RpcPeer, installViewProjections} from '@nestos/app-transport/application';
import {executionSessionReference} from '@nestos/app-contracts';
import {kanbanReference} from '@nestos/kanban/contracts';

it('reads Kanban state over RPC after user-bound domain commands', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'web', startupMode: 'interactive', digitalTwinAutoStart: false});
    const operationView = {revision: 'snapshot', operations: [{id: 'merge', label: 'Merge', state: 'waiting-confirmation', enabled: true, fields: [{id: 'file', label: 'File', choices: [{id: 'keep', label: 'Keep'}]}]}]};
    const operationPorts = {itemOperations: vi.fn(async () => operationView), runItemOperation: vi.fn(async () => operationView), bindItemOperation: vi.fn(async () => operationView)};
    const recoveryPorts={controlRecordConversation:vi.fn(async()=>{}),taskRecovery:vi.fn(async()=>({itemId:'card',revision:'r',related:[],canRetry:true,canSelectCurrentVersion:false})),recoverTask:vi.fn(async()=>({operationId:'retry',state:'pending'})),startRecordConversation:vi.fn(async()=>({id:'discussion',boardId:'rpc-board',state:'clarifying',createdAt:1,resourceId:'/native/original'})),recordConversations:vi.fn(async()=>[]),previewTaskRestart:vi.fn(async()=>({itemId:'card',version:'v',affected:[{id:'card',title:'Card',status:'cancelled',started:true}]})),restartTask:vi.fn(async()=>({operationId:'restart',itemId:'card',state:'stopping',affectedIds:['card']}))};
    Object.assign(runtime.kanban!, operationPorts,recoveryPorts);
    const view = await openApplicationView(runtime), report = vi.fn();
    let server!: RpcPeer;
    const client = new RpcPeer('client', call => server.handle(call), report, installViewProjections);
    server = new RpcPeer('server', async call => {client.applyUpdates(await server.refresh()); return client.handle(call);}, report);
    try {
        const boot = await server.bootstrap({services: view.services, backend: view.backend}); client.applyUpdates(boot.updates);
        const remote = client.decode(boot.value!), kanban = remote.services.kanban;
        expect(kanban.execute).toBeUndefined();
        expect(await kanban.taskRecovery('rpc-board','card')).toMatchObject({itemId:'card',canRetry:true});
        expect(await kanban.recoverTask('rpc-board',{operationId:'retry',itemId:'card',action:'retry',expectedRevision:'r'})).toMatchObject({state:'pending'});
        expect(await kanban.startRecordConversation('rpc-board',{operationId:'discussion'})).toMatchObject({resourceId:'/native/original'});
        expect(await kanban.recordConversations('rpc-board')).toEqual([]);
        const conversationControl={conversationId:'discussion',operationId:'ack-discussion',action:'dismiss-attention',fingerprint:'a'.repeat(64)};
        await kanban.controlRecordConversation('rpc-board',conversationControl);expect(recoveryPorts.controlRecordConversation).toHaveBeenCalledWith('rpc-board',conversationControl);
        expect(await kanban.previewTaskRestart('rpc-board','card')).toMatchObject({version:'v'});
        const restart={operationId:'restart',itemId:'card',version:'v',confirmed:true};
        expect(await kanban.restartTask('rpc-board',restart)).toMatchObject({state:'stopping'});expect(recoveryPorts.restartTask).toHaveBeenCalledWith('rpc-board',restart);
        const initial = await remote.backend.initialFiles();
        expect((await initial.list()).find((entry: {id: string}) => entry.id === 'kanban:nestos-demo')).toMatchObject({group: 'kanban', exists: true});
        expect(await initial.restore(['kanban:nestos-demo'])).toEqual([{id: 'kanban:nestos-demo', status: 'preserved'}]);
        const actor = await kanban.currentPrincipal(); expect(actor).toEqual({kind: 'human', id: 'admin'});
        const automation = await kanban.automationCatalog();
        expect(automation).toMatchObject({coordinator: {kind: 'service', id: 'kanban-planner'}, worker: {kind: 'service', id: 'kanban-worker'}});
        expect(Array.isArray(automation.targets)).toBe(true);
        const board = await kanban.create({id: 'board', title: 'Work', scope: {kind: 'system'}, members: [{...actor, responsibility: 'Work', roles: ['worker','coordinator','reviewer']}], policy: {requireEstimate: false, review: 'assignee'}, notifications: {rules: {'create-item': 'info'}}});
        const parent = await runtime.kanban!.execute(board.id, {operationId: 'create-parent', expectedRevision: board.revision, command: {
            type: 'create-item', item: {id: 'parent', taskType: 'coordination', title: 'Coordinate', responsibility: 'Manage', acceptance: 'Verified'},
        }});
        await runtime.kanban!.execute(board.id, {operationId: 'create-card', expectedRevision: parent.revision, command: {type: 'create-item',
            item: {id: 'card', taskType: 'execution', title: 'PRIVATE_CARD_TITLE', responsibility: 'PRIVATE_BODY', acceptance: 'Verified'},
            planning: {kind: 'task', parentId: 'parent', priority: 2, dependencies: [], references: []},
        }});
        const directory = await kanban.catalog();
        const card = directory.find((entry: {id: string}) => entry.id === board.id).items.find((item: {id: string}) => item.id === 'card');
        expect(card).toEqual({id:'card',title:'PRIVATE_CARD_TITLE',number:1,taskType:'execution'});
        expect(JSON.stringify(directory)).not.toContain('PRIVATE_BODY');
        const page = await kanban.query(board.id, {view: 'backlog'}); expect(page.items.some((entry: {item?: {id: string}; id?: string}) => (entry.item?.id ?? entry.id) === 'card')).toBe(true);
        const candidates = await kanban.suggest(board.id, {kind: 'item', search: 'PRIVATE_CARD_TITLE'});
        expect(candidates.items[0]).toMatchObject({id: 'card', label: 'PRIVATE_CARD_TITLE'}); expect(JSON.stringify(candidates)).not.toContain('PRIVATE_BODY');
        const read = await kanban.item(board.id, 'card'); expect(read.item.status).toBe('backlog');
        expect(await kanban.resolve(kanbanReference(board, read.item))).toMatchObject({boardId:board.id,itemId:'card'});
        expect(read.task.phase).toBe('waiting-start');expect(read.task.startAt-read.item.createdAt).toBe(300000);
        expect((await kanban.query(board.id,{view:'all',phase:'waiting-start'})).items.find((item:{id:string})=>item.id==='card')?.task).toMatchObject(read.task);
        expect(await kanban.analysisStatus(board.id, 'card')).toBeNull();
        const notifications = await runtime.events.listNotifications();
        expect(notifications.items.some(({event}) => event.value.type === 'kanban.create-item' && event.value.operationId === 'create-card')).toBe(true);
        expect(JSON.stringify(notifications)).not.toContain('PRIVATE_');
        await runtime.kanban!.execute(board.id,{operationId:'archive-fixture-create',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'append-record',record:{id:'archive-fixture',kind:'decision',title:'Closed proposal',content:'Scope',rationale:'Done',itemIds:[],sources:[]}}});
        await runtime.kanban!.execute(board.id,{operationId:'archive-fixture-reject',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'review-record',recordId:'archive-fixture',accept:false}});
        const archiveRevision=(await kanban.record(board.id,'archive-fixture')).revision;
        expect(await kanban.archiveRecords(board.id,{operationId:'archive-rpc',records:[{recordId:'archive-fixture',expectedRevision:archiveRevision}]})).toMatchObject({items:[{recordId:'archive-fixture',outcome:'archived'}]});
        expect((await kanban.records(board.id)).items.some((row:{id:string})=>row.id==='archive-fixture')).toBe(false);
        expect((await kanban.records(board.id,{includeArchived:true})).items.find((row:{id:string})=>row.id==='archive-fixture')).toMatchObject({status:'rejected',archivedAt:expect.any(Number)});
        expect((await kanban.record(board.id,'archive-fixture')).status).toBe('rejected');

        const sessionId = await runtime.sessionRepository.createSession('Autocomplete planning session');
        const sessions = await kanban.suggest(board.id, {kind: 'session', search: 'Autocomplete planning'});
        expect(sessions.items[0]).toMatchObject({id: sessionId, label: 'Autocomplete planning session'});
        await runtime.kanban!.execute(board.id,{operationId:'bind-execution-session',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'link-reference',itemId:'card',reference:executionSessionReference(sessionId,'binding-one')}});
        const execution=await kanban.executionSession(board.id,'card');expect(execution.current.sessionId).toBe(sessionId);
        expect(execution.history).toEqual([{sessionId,bindingId:'binding-one',current:true}]);
        const related = await kanban.executionSession(board.id,'card',{includeRelated:true});
        expect(related.sessions).toEqual([expect.objectContaining({sessionId,current:true,purposes:['execution'],executions:[]})]);
        expect(related.sessionsCode).toBeUndefined();
        expect((await kanban.queryActivity(board.id,{view:'all'})).items.find((item:{id:string})=>item.id==='card').execution.sessionId).toBe(sessionId);
        expect(JSON.stringify(execution)).not.toContain('taskId');
        expect(await kanban.itemOperations(board.id, 'card')).toEqual(operationView);
        const operation = {operationId: 'merge-review', itemId: 'card', action: 'merge', expectedRevision: 'snapshot', confirmed: true, selections: {file: 'keep'}};
        expect(await kanban.runItemOperation(board.id, operation)).toEqual(operationView); expect(operationPorts.runItemOperation).toHaveBeenCalledWith(board.id, operation);
        const reconciliation={operationId:'check-original-merge',itemId:'card',action:'merge',expectedRevision:'snapshot',reconcile:{runId:'merge-review'}};
        expect(await kanban.runItemOperation(board.id,reconciliation)).toEqual(operationView);
        expect(operationPorts.runItemOperation).toHaveBeenLastCalledWith(board.id,reconciliation);
        const binding = {operationId: 'bind-review', itemId: 'card', action: 'merge', expectedRevision: 'snapshot', target: {system: 'nestos-published-flow', id: 'merge-project', revision: '1'}};
        expect(await kanban.bindItemOperation(board.id, binding)).toEqual(operationView); expect(operationPorts.bindItemOperation).toHaveBeenCalledWith(board.id, binding);
        const current = await kanban.read(board.id);
        await runtime.kanban!.execute(board.id, {operationId: 'record-log', expectedRevision: current.revision, command: {type: 'append-record', record: {id: 'log', kind: 'log', title: 'Work evidence', content: 'PRIVATE_LOG_BODY', itemIds: ['card'], sources: []}}});
        expect((await kanban.records(board.id, {itemId: 'card'})).items).toEqual(expect.arrayContaining([expect.objectContaining({id: 'log', kind: 'log'})]));
        expect((await kanban.record(board.id, 'log')).content).toBe('PRIVATE_LOG_BODY');
        expect(JSON.stringify(await runtime.events.listNotifications())).not.toContain('PRIVATE_LOG_BODY');
        expect((await kanban.workflow(board.id)).ready).toEqual([]);
        const resources=await kanban.itemResources(board.id);expect(Array.isArray(resources.resources)).toBe(true);
        await runtime.kanban!.execute(board.id,{operationId:'publish-work',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'publish-plan',plan:{schema:'kanban.plan/1',rootItemId:'parent',id:'work',revision:1,sealed:true,items:[{id:'action',title:'Action',responsibility:'Build',acceptance:'Verified',assignee:actor,dependsOn:[]}]}}});
        expect((await kanban.workflow(board.id)).ready).toEqual(['action']);
        await runtime.kanban!.execute(board.id,{operationId:'dispatch-work',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'prepare-dispatch',itemId:'action',dispatchId:'dispatch'}});
        const dispatch=(await kanban.workflow(board.id)).dispatches.dispatch;
        await runtime.kanban!.execute(board.id,{operationId:'observe-work',expectedRevision:(await kanban.read(board.id)).revision,command:{type:'observe-execution',dispatchId:dispatch.id,fence:dispatch.fence,outcome:'succeeded'}});
        expect((await kanban.workflow(board.id)).completedPlans).toEqual(['work']);
        await expect(kanban.create({id: 'wrong-store', title: 'Project', scope: {kind: 'project', projectId: 'other'}, members: [{...actor, responsibility: 'Work'}]})).rejects.toMatchObject({code: 'PROJECT_STORE_REQUIRED'});
        const disposable = await kanban.create({id: 'delete-fixture', title: 'Delete fixture', scope: {kind: 'system'}, members: [{...actor, responsibility: 'Manage', roles: ['coordinator', 'worker']}]});
        const preview = await kanban.previewDeletion(disposable.id);
        expect(preview).toMatchObject({boardId: disposable.id, blockers: [], resources: []});
        const removeRequest = {operationId: 'delete-fixture', version: preview.version, expectedRevision: preview.revision, cleanup: false};
        await kanban.deleteBoard(disposable.id, removeRequest); await kanban.deleteBoard(disposable.id, removeRequest);
        expect((await kanban.catalog()).some((row: {id: string}) => row.id === disposable.id)).toBe(false);
        expect((await kanban.read(disposable.id)).deletedAt).toBeTypeOf('number');
        expect(report).not.toHaveBeenCalled();
    } finally {await client.close(); await server.close(); await view.close(); await runtime.dispose();}
}, 15000);

it('keeps fix and linked reply mutations callable through the declared Kanban RPC capability',async()=>{
    const fixTask=vi.fn(async(_board,request)=>({id:request.operationId,sessionId:'fix-session'})),replyTask=vi.fn(async()=>{}),report=vi.fn();let server!:RpcPeer;
    const client=new RpcPeer('client',call=>server.handle(call),report,installViewProjections);
    server=new RpcPeer('server',async call=>{client.applyUpdates(await server.refresh());return client.handle(call);},report);
    try {
        const boot=await server.bootstrap({overview:async()=>({}),related:async()=>[],scan:async()=>{},execute:async()=>{},fixTask,replyTask});client.applyUpdates(boot.updates);const remote=client.decode(boot.value!);
        const request={itemId:'original',operationId:'stable-fix'};expect(await remote.fixTask('development',request)).toMatchObject({sessionId:'fix-session'});
        await remote.replyTask('development',request);expect(fixTask).toHaveBeenCalledExactlyOnceWith('development',request);expect(replyTask).toHaveBeenCalledExactlyOnceWith('development',request);expect(report).not.toHaveBeenCalled();
    }finally{await client.close();await server.close();}
});

it('reads board settings over RPC and reflects domain writes with stable operation identity',async()=>{
    const runtime=await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'web',startupMode:'interactive',digitalTwinAutoStart:false});
    const boardSettings=vi.fn(async()=>({fields:[{name:'harness-execution',label:'Execution',choices:[{value:'',label:'Default'},{value:'codex',label:'Codex'}]}]}));
    Object.assign(runtime.kanban!,{boardSettings});const view=await openApplicationView(runtime),report=vi.fn();let server!:RpcPeer;
    const client=new RpcPeer('client',call=>server.handle(call),report,installViewProjections);
    server=new RpcPeer('server',async call=>{client.applyUpdates(await server.refresh());return client.handle(call);},report);
    try{
        const boot=await server.bootstrap({services:view.services,backend:view.backend});client.applyUpdates(boot.updates);const remote=client.decode(boot.value!).services.kanban;
        const actor=await remote.currentPrincipal();const board=await remote.create({id:'settings-rpc',title:'Settings',scope:{kind:'system'},members:[{...actor,responsibility:'Manage',roles:['coordinator','reviewer','worker']}]});
        expect((await remote.boardSettings(board.id)).fields[0].name).toBe('harness-execution');expect(boardSettings).toHaveBeenCalledWith(board.id);
        const request={operationId:'settings-save',expectedRevision:board.revision,command:{type:'configure-board-settings' as const,settings:{'harness-execution':'codex'}}};
        await runtime.kanban!.execute(board.id,request);await runtime.kanban!.execute(board.id,request);
        expect((await remote.read(board.id)).settings).toEqual({'harness-execution':'codex'});
        await expect(runtime.kanban!.execute(board.id,{...request,operationId:'stale-save'})).rejects.toMatchObject({code:'REVISION_CONFLICT'});expect(report).not.toHaveBeenCalled();
    }finally{await client.close();await server.close();await view.close();await runtime.dispose();}
},15000);

it('round-trips draft removal as one declared mutation RPC with per-entry receipts',async()=>{
    const removeRecordConversations=vi.fn(async()=>({items:[{conversationId:'draft',outcome:'removed'}]})),report=vi.fn(),calls:unknown[]=[];let server!:RpcPeer;
    const client=new RpcPeer('client',call=>{calls.push(call);return server.handle(call);},report,installViewProjections);
    server=new RpcPeer('server',async call=>{client.applyUpdates(await server.refresh());return client.handle(call);},report);
    try {
        const boot=await server.bootstrap({overview:async()=>({}),related:async()=>[],scan:async()=>{},execute:async()=>{},removeRecordConversations});client.applyUpdates(boot.updates);
        const remote=client.decode(boot.value!),request={requests:[{conversationId:'draft',operationId:'remove-draft',action:'remove-draft',fingerprint:'a'.repeat(64),confirmed:true}]};
        calls.length=0;expect(await remote.removeRecordConversations('board',request)).toEqual({items:[{conversationId:'draft',outcome:'removed'}]});
        expect(removeRecordConversations).toHaveBeenCalledExactlyOnceWith('board',request);expect(calls).toHaveLength(1);expect(report).not.toHaveBeenCalled();
    }finally{await client.close();await server.close();}
});

it('round-trips decision launch choices, Harness catalogs and concrete prerequisite failures',async()=>{
    const modules=[{id:'software-development',version:'1',label:'Software development'}];
    const decisionModules=vi.fn(async()=>modules),startRecordConversation=vi.fn(async()=>({id:'conversation'}));
    const models=[{id:'model',label:'Model',reasoningEfforts:[{id:'high',label:'High'}]}];
    const decisionHarnessModels=vi.fn(async()=>models);
    const recoverTask=vi.fn(async()=>({operationId:'check',state:'blocked',code:'WORKSPACE_PREREQUISITES_MISSING',missing:['tool:pnpm']}));
    let server!:RpcPeer;
    const client=new RpcPeer('client',call=>server.handle(call),vi.fn(),installViewProjections);
    server=new RpcPeer('server',async call=>{client.applyUpdates(await server.refresh());return client.handle(call);},vi.fn());
    try {
        const boot=await server.bootstrap({overview:async()=>({}),related:async()=>[],scan:async()=>{},execute:async()=>{},decisionModules,decisionHarnessModels,startRecordConversation,recoverTask});
        client.applyUpdates(boot.updates);const remote=client.decode(boot.value!);
        expect(await remote.decisionModules()).toEqual(modules);
        expect(await remote.decisionHarnessModels('development','project','profile')).toEqual(models);
        expect(decisionHarnessModels).toHaveBeenCalledExactlyOnceWith('development','project','profile');
        const draft={operationId:'start',moduleIds:['software-development'],manualStart:true,harnesses:{execution:'profile'},
            harnessModels:{execution:{modelId:'model',reasoningEffort:'high'}}};
        await remote.startRecordConversation('development',draft);
        expect(startRecordConversation).toHaveBeenCalledExactlyOnceWith('development',draft);
        expect(await remote.recoverTask('development',{operationId:'check',itemId:'task',expectedRevision:'revision',action:'recheck'}))
            .toMatchObject({state:'blocked',missing:['tool:pnpm']});
    }finally{await client.close();await server.close();}
});
