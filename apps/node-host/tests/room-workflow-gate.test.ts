import {workflowExecutor} from '../../../backend/app-core/tests/fixtures/kanban-swarm';
import {oversellingScript} from '../../../backend/app-core/tests/fixtures/overselling-script';
import {NestosInitialFiles} from '../../../backend/app-core/src/presets/initial-files';
import {swarmRecovery} from '../../../backend/app-core/src/presets/swarm-recovery';
import {createSuperadminTools} from '../../../backend/app-core/src/superadmin/tools';
import {changeDiscussionGroup,discussionGroups} from '../../../backend/app-core/src/rooms/discussion-groups';
import {RoomExecution} from '../../../backend/app-core/src/rooms/execution';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {InMemoryOperationStore} from '@nestos/appbus/server';
import {AppBusApi} from '../src/http/appbus-api';
import {expect, it, vi} from 'vitest';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {getLogger} from '@nestos/common';
import {createApplicationRuntime} from '@nestos/app-core';
import {MemoryBackend} from '@nestos/vfs-core';
import type {RoomSettings, RunnableNode, SubPlanSpec} from '@nestos/app-contracts/services';
import {NodeWorkflowExternal} from '../src/runtime/workflow-external';
import {WorkflowProjects} from '../src/storage/room-workflow-projects';

async function modelStorage() {
    const storage=new MemoryBackend();
    await storage.init();
    for (const path of ['/etc','/etc/llm','/etc/llm/.providers','/etc/llm/.connections']) await storage.mkdir(path);
    const json=(obj:object)=>new TextEncoder().encode(JSON.stringify(obj));
    await storage.write('/etc/llm/.providers/mock.json',json({id:'mock',name:'Mock',implementation:'openai-compatible',
        apiKey:'fixture',baseURL:'http://localhost:18449',models:[{id:'model',name:'Model',maxOutput:32768}]}));
    await storage.write('/etc/llm/.connections/review.json',json({id:'review',name:'Review',providerId:'mock',tiers:{standard:'model'}}));
    return storage;
}

const settings: RoomSettings={title:'Review',rules:'Review the premise',maxTurns:2,tokenBudget:16_384,
    members:[{alias:'reviewer',instructions:'Verify',target:{kind:'connection',id:'review'},modelId:'model'}]};
const node=(nodeId:string,dependsOn:string[]): RunnableNode=>({nodeId,dependsOn,executor:{nodeKind:'swarm_room',settings,fallbackModels:[]},
    onSignal:dependsOn.length ? [{signal:'REVISE',targetNodeId:'first',maxIterations:1}] : [],checkpointBeforeStart:!!dependsOn.length});
const plan: SubPlanSpec={title:'Gate review',nodes:[node('first',[]),node('second',['first'])],
    policy:{maxDepth:1,maxConcurrency:2,rootTokenBudget:300000,wallClockTimeoutMs:120000,approvalTimeoutMs:120000}};

function modelFixture(options: {decision?:boolean;script?:ReturnType<typeof oversellingScript>;batch?:'reads'|'mixed';cite?:{entryId:string;blobSha:string};onClarification?:()=>Promise<void>;flood?:boolean;external?:import('@nestos/app-core').WorkflowExternalPort;proposal?:SubPlanSpec;clarify?:boolean;missing?:boolean;malformedCommits?:number;discussionRead?:boolean;status?:()=>number;beforeResponse?:()=>Promise<void>;authorize?:()=>void;pauseStream?:()=>Promise<void>}={}) {
    let revise=true, sequence=0,active=0,peak=0,throttled=0,malformed=options.malformedCommits ?? 0;
    const calls: string[]=[];
    const turns=new Map<string,number>();
    const fetch=vi.fn(async (_url,init?:RequestInit)=>{
        const request=JSON.parse(String(init?.body)), messages=request.messages, tools=request.tools ?? [];
        if (options.flood) {
            active++;peak=Math.max(peak,active);
            if (active>2) {active--;throttled++;return new Response('{}',{status:429});}
            await new Promise(r=>setTimeout(r,50));active--;
        }
        await options.beforeResponse?.();
        const status=options.status?.() ?? 200;
        if (status!==200) return new Response(JSON.stringify({error:{message:'Access denied',type:'authentication_error'}}),
            {status,headers:{'Content-Type':'application/json'}});
        const closing=tools.length>0;
        let content:string|null=JSON.stringify({text:'Discussion completed',done:true});
        let tool_calls;
        const inRoom=String(messages[0].content).includes('turn-based collaboration room');
        if (options.script && !inRoom) {
            const input=JSON.parse(messages[1].content),k=input.node+'-'+input.attemptSeq;
            const turn=(turns.get(k) ?? 0)+1;
            turns.set(k,turn);
            const result=await options.script.respond({nodeId:input.node,attemptSeq:input.attemptSeq,turn},request);
            content=result.content;tool_calls=result.tool_calls;
        } else if (options.script) {
            content=JSON.stringify({text:String(messages[0].content).includes('consistency,')?'库存表已强制乐观锁。':'同意楼上意见',done:true});
        } else if (options.discussionRead && inRoom && closing) {
            tool_calls=[{id:'discussion-search',type:'function',function:{name:'search_blackboard',arguments:JSON.stringify({query:'Synthetic premise',filters:{}})}}];
            content=null;
        } else if (options.discussionRead && inRoom) {
            expect(messages.map((message: {role:string})=>message.role)).toEqual(['system','user','user']);
            expect(messages[0].content).not.toContain('commit_blackboard_snapshot');
            expect(JSON.parse(messages.at(-1).content).evidence[0]).toContain('Synthetic premise');
            content=JSON.stringify({text:'Review the premise before drawing conclusions.',done:true});
        } else if (inRoom && String(messages[0].content).includes('A publication leaves the conversation open')) {
            content=JSON.stringify({text:'Discussion completed',done:true,artifact:{name:'Fixture decision',content:'Prefer database validation'}});
        } else if (options.batch && inRoom && closing) {
            const read={name:'read_entries',arguments:JSON.stringify({entryIds:[]})};
            const next=options.batch==='reads'?{name:'search_blackboard',arguments:JSON.stringify({query:'',filters:{}})}:
                {name:'commit_blackboard_snapshot',arguments:JSON.stringify({entries:[]})};
            tool_calls=[read,next].map(fn=>({id:'batch-'+sequence++,type:'function',function:fn}));content=null;
        } else if (options.cite?.entryId && inRoom && closing && !String(messages.at(-1).content).includes('Verified opening claim')) {
            calls.push('read-source');content=null;
            tool_calls=[{id:'verify-'+sequence++,type:'function',function:{name:'read_entries',arguments:JSON.stringify({entryIds:[options.cite.entryId]})}}];
        } else if (options.clarify && inRoom && closing && String(messages.at(-1).content).includes('Reviewed evidence')) {
            calls.push('request_clarification');content=null;
            tool_calls=[{id:'ask-'+sequence++,type:'function',function:{name:'request_clarification',arguments:JSON.stringify({
                targetNodeId:'first',question:'What was verified?',budgetCap:4096})}}];
        } else if (String(messages[0].content).includes('Answer the question using only')) {
            calls.push('clarification-answer');await options.onClarification?.();const record=JSON.parse(messages[1].content).records[0];content=JSON.stringify({entryId:record.id,quote:record.body});
        } else if (inRoom && closing && options.missing) {
            calls.push('unstructured');
        } else if (inRoom && closing) {
            calls.push(String(messages.at(-1).content));
            const first=String(messages.at(-1).content).includes('Reviewed evidence');
            tool_calls=[{id:'room-call-'+sequence++,type:'function',function:{name:'commit_blackboard_snapshot',arguments:JSON.stringify({
                entries:[{entryId:'entry-'+sequence,kind:first?'dead_end':options.decision?'decision':'evidence',title:first?'Do not repeat the failed premise':'Source',
                    body:'Reviewed evidence',citations:[]}]})}}];
            calls.push('commit_blackboard_snapshot');
            content=null;
        } else if (closing && options.missing) {
            calls.push('unstructured');
            content='PASS';
        } else if (closing) {
            const input=JSON.parse(messages[1].content);
            const publish=tools.some((tool:{function:{name:string}})=>tool.function.name==='commit_blackboard_snapshot');
            const name=publish?'commit_blackboard_snapshot':'submit_control_signal';
            const reviseNow=!publish && input.node==='second' && revise;
            const args=publish ? {entries:[{entryId:'entry-'+sequence,kind:input.node==='second'?'dead_end':options.decision?'decision':'evidence',
                title:input.node==='second'?'Do not repeat the failed premise':'Source',body:'Reviewed evidence',citations:[]}]}
                : {...JSON.parse(messages.at(-1).content),signal:reviseNow?'REVISE':'PASS',...(reviseNow?{targetNodeId:'first'}:{})};
            if (options.cite && publish && input.node==='first') Object.assign(args,{entries:[{entryId:'opening-claim',kind:'claim',
                title:'Verified opening claim',body:'Opening total',citations:[options.cite.entryId],citationLines:[{...options.cite,startLine:1,endLine:1}]}]});
            if (options.proposal && !publish && input.node==='first') Object.assign(args,{signal:'PROPOSE_SUBPLAN',subPlanDraft:options.proposal});
            if (reviseNow) revise=false;
            calls.push(name);
            const omitEntries=publish&&malformed>0;
            if(omitEntries) malformed--;
            tool_calls=[{id:'call-'+sequence++,type:'function',function:{name,arguments:JSON.stringify(omitEntries?{}:args)}}];
            content=null;
        } else calls.push(String(messages.at(-1).content));
        const usage={prompt_tokens:20,completion_tokens:5,total_tokens:25};
        const finish_reason=tool_calls?.length?'tool_calls':'stop';
        if (request.stream) return fixtureStream(content,tool_calls,finish_reason,usage,options.pauseStream);
        return new Response(JSON.stringify({id:'result',object:'chat.completion',created:1,model:'model',
            choices:[{index:0,message:{role:'assistant',content,tool_calls},finish_reason}],usage}),{headers:{'Content-Type':'application/json'}});
    });
    return {fetch,calls,pressure:()=>({peak,throttled})};
}

function fixtureStream(content:string|null,tools:unknown[]|undefined,reason:string,usage:object,pause?:()=>Promise<void>):Response {
    const encoder=new TextEncoder();
    const stream=new ReadableStream<Uint8Array>({async start(controller){
        const push=(data:object)=>controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        const chunk=(delta:object)=>push({id:'result',model:'model',choices:[{index:0,delta,finish_reason:null}]});
        if (tools?.length) chunk({tool_calls:tools.map((call,index)=>({...call as object,index}))});
        if (content) {
            const middle=Math.floor(content.length/2);
            chunk({content:content.slice(0,middle)});
            await pause?.();
            chunk({content:content.slice(middle)});
        }
        push({id:'result',model:'model',choices:[{index:0,delta:{},finish_reason:reason}],usage});
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
    }});
    return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
}

async function withHost(options:Parameters<typeof modelFixture>[0],test:(fixture:{
    runtime:Awaited<ReturnType<typeof createApplicationRuntime>>;host:()=>Awaited<ReturnType<typeof createApplicationRuntime>>;projectId:string;model:ReturnType<typeof modelFixture>;
    restart:()=>Promise<NonNullable<Awaited<ReturnType<typeof createApplicationRuntime>>['roomWorkflows']>>
})=>Promise<void>) {
    const directory=await mkdtemp(join(tmpdir(),'workflow-gate-'));
    let projects=new WorkflowProjects(directory);
    const model=modelFixture(options);
    vi.stubGlobal('fetch',model.fetch);
    const storage=await modelStorage(), keepStorage=vi.spyOn(storage,'close').mockResolvedValue(undefined);
    const boot=()=>createApplicationRuntime({backend:storage,ownerKind:'cli',digitalTwinAutoStart:false,moduleAuthorization:action=>{if(action==='flows.execute') options?.authorize?.();},workflowRepository:projects.open,workflowExternal:options.external});
    let runtime=await boot();
    const restart=async()=>{
        await runtime.dispose(); await projects.close();
        projects=new WorkflowProjects(directory);runtime=await boot();
        return runtime.roomWorkflows!;
    };
    try {await test({runtime,host:()=>runtime,model,projectId:(await runtime.projects.personal()).project.id,restart});}
    finally {
        await runtime.dispose();await projects.close();keepStorage.mockRestore();await storage.close();
        vi.unstubAllGlobals();await rm(directory,{recursive:true,force:true});
    }
}

it('routes real Room and Kernel tool receipts across a checkpoint, a REVISE and a fresh Room',async ()=>{
    await withHost({},async({runtime,projectId,model,restart})=>{
        let api=runtime.roomWorkflows!;
        const scope=()=>({operationId:randomUUID(),projectId}), runId=randomUUID(), branchId=randomUUID();
        const base={runId,branchId}, preview=await api.preview({...scope(),plan,evidenceEntryIds:[]});
        const start={...scope(),...base,kind:'start' as const,plan,evidenceEntryIds:[],confirmDigest:preview.confirmDigest};
        await api.change(start);
        const read=()=>api.readBranch({...scope(),...base});
        for (let attempt=1;attempt<=2;attempt++) {
            await vi.waitFor(async()=>{
                const state=await read();
                expect(state.invocations.map(row=>[row.nodeId,row.status,row.attemptSeq,row.errorCode])).toContainEqual(['second','waiting_approval',attempt,undefined]);
            },{timeout:25000,interval:300});
            if (attempt===1) {
                api=await restart();
                const coldStart=performance.now(), cold=await read(), warmStart=performance.now();
                expect(await read()).toEqual(cold);
                const warmEnd=performance.now();
                console.info('workflow.checkpoint.read', {coldMs:warmStart-coldStart,warmMs:warmEnd-warmStart,
                    invocations:cold.invocations.length,snapshots:cold.snapshots.length,logicalCallsPerRead:1,httpRequests:0});
                await api.change(start);
            }
            const state=await read(), row=state.invocations.at(-1)!;
            const approve={...scope(),...base,kind:'approve' as const,invocationId:row.invocationId,
                snapshotId:row.pinnedSnapshotIds.at(-1)!,confirmDigest:preview.confirmDigest};
            await api.change(approve);
            await api.change(approve);
        }
        await vi.waitFor(async()=>expect((await read()).invocations.map(r=>r.status)).toEqual(Array(4).fill('completed')),{timeout:25000});
        const state=await read();
        expect(new Set(state.invocations.map(row=>row.roomId)).size).toBe(4);
        expect(model.calls.filter(call=>call==='submit_control_signal')).toHaveLength(4);
        expect(model.calls.filter(call=>call.includes('Do not repeat the failed premise')).length).toBeGreaterThan(0);
        expect(model.calls.filter(call=>call==='commit_blackboard_snapshot')).toHaveLength(4);
    });
},90000);

it('blocks after one independent committer retry and never accepts PASS from prose',async()=>{
    await withHost({missing:true},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, base={projectId,runId:randomUUID(),branchId:randomUUID()};
        const {confirmDigest}=await api.preview({...base,operationId:randomUUID(),plan,evidenceEntryIds:[]});
        await api.change({...base,operationId:randomUUID(),plan,evidenceEntryIds:[],kind:'start',confirmDigest});
        await vi.waitFor(async()=>{
            const {invocations}=await api.readBranch({...base,operationId:randomUUID()});
            expect(invocations).toHaveLength(1);
            expect(invocations[0]).toMatchObject({status:'blocked',errorCode:'MISSING_HANDOFF'});
        },{timeout:20000});
        expect(model.calls.filter(call=>call==='unstructured')).toHaveLength(2);
    });
},30000);

it('cancels a waiting checkpoint and prevents any later admission or duplicate release',async()=>{
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, base={projectId,runId:randomUUID(),branchId:randomUUID()};
        const frozen={...plan,nodes:plan.nodes.map(n=>({...n,checkpointBeforeStart:true}))};
        const {confirmDigest}=await api.preview({...base,operationId:randomUUID(),plan:frozen,evidenceEntryIds:[]});
        await api.change({...base,operationId:randomUUID(),plan:frozen,evidenceEntryIds:[],kind:'start',confirmDigest});
        const cancel={...base,operationId:randomUUID(),kind:'cancel' as const};
        await api.change(cancel);
        await api.change(cancel);
        const read=()=>api.readBranch({...base,operationId:randomUUID()});
        await vi.waitFor(async()=>expect((await read()).invocations.map(r=>r.status)).toEqual(['canceled']));
        const {invocations}=await read();
        await expect(api.change({...base,operationId:randomUUID(),kind:'approve',confirmDigest,
            snapshotId:'',invocationId:invocations[0]!.invocationId})).rejects.toThrow('CHECKPOINT_CHANGED');
        expect(model.calls).toEqual([]);
    });
},20000);

it('rejects a changed request reusing the operation ID after accepting a workflow',async()=>{
    await withHost({},async({runtime,projectId})=>{
        const api=runtime.roomWorkflows!, base={projectId,runId:randomUUID(),branchId:randomUUID()};
        const frozen={...plan,nodes:plan.nodes.map(n=>({...n,checkpointBeforeStart:true}))};
        const {confirmDigest}=await api.preview({...base,operationId:randomUUID(),plan:frozen,evidenceEntryIds:[]});
        const start={...base,operationId:randomUUID(),plan:frozen,evidenceEntryIds:[],kind:'start' as const,confirmDigest};
        await api.change(start);
        await expect(api.change({...start,plan:{...frozen,title:'Changed'}})).rejects.toThrow('IDEMPOTENCY_MISMATCH');
    });
},15000);

it('keeps a running cancellation pending until the admitted provider call settles, fencing its late proposal',async()=>{
    let entered=false, release=()=>{};
    const pending=new Promise<void>(resolve=>{release=resolve;});
    await withHost({beforeResponse:async()=>{entered=true;await pending;}},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, base={projectId,runId:randomUUID(),branchId:randomUUID()};
        const {confirmDigest}=await api.preview({...base,operationId:randomUUID(),plan,evidenceEntryIds:[]});
        const read=()=>api.readBranch({...base,operationId:randomUUID()});
        try {
            await api.change({...base,operationId:randomUUID(),plan,evidenceEntryIds:[],kind:'start',confirmDigest});
            await vi.waitFor(()=>expect(entered).toBe(true),{timeout:10000});
            await api.change({...base,operationId:randomUUID(),kind:'cancel'});
            expect((await read()).invocations.map(row=>row.status)).toEqual(['canceling']);
        } finally {release();}
        await vi.waitFor(async()=>expect((await read()).invocations.map(row=>row.status)).toEqual(['canceled']),{timeout:10000});
        expect((await read()).snapshots).toHaveLength(0);
        expect(model.fetch).toHaveBeenCalledTimes(1);
    });
},30000);

type Operator=NonNullable<Awaited<ReturnType<typeof createApplicationRuntime>>['roomWorkflows']>;
async function prepared(api:Operator,projectId:string,definition:SubPlanSpec) {
    const base={projectId,runId:randomUUID(),branchId:randomUUID()};
    const scope=()=>({...base,operationId:randomUUID()});
    const {confirmDigest}=await api.preview({...scope(),plan:definition,evidenceEntryIds:[]});
    const start={...scope(),kind:'start' as const,plan:definition,confirmDigest,evidenceEntryIds:[]};
    return {start,scope,read:()=>api.readBranch(scope())};
}
const one={...plan,nodes:[node('first',[])]};

it.each([[1,'completed'],[2,'blocked']] as const)('gives a structurally invalid handoff one repair with %s malformed commits',async(malformedCommits,status)=>{
    const unit=one.nodes[0]!;
    if(unit.executor.nodeKind!=='swarm_room') throw Error('fixture');
    const members=[{...settings.members[0]!,role:'moderator' as const},
        {...settings.members[0]!,alias:'specialist',role:'participant' as const}];
    const definition={...one,nodes:[{...unit,executor:{...unit.executor,participantReads:false,
        allowedTools:['read_entries','commit_blackboard_snapshot','submit_control_signal'],
        settings:{...settings,speakingMode:'parallel' as const,members,maxTurns:1}}}]};
    await withHost({malformedCommits},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,{start,read}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]?.status).toBe(status),{timeout:12000});
        expect(model.calls.filter(call=>call==='commit_blackboard_snapshot')).toHaveLength(2);
        if(status==='blocked') expect((await read()).invocations[0]?.errorCode).toBe('MISSING_HANDOFF');
    });
},20000);

it('keeps blackboard tools with the closer when participant reads are disabled',async()=>{
    const members=[{...settings.members[0]!,role:'moderator' as const},
        {...settings.members[0]!,alias:'specialist',role:'participant' as const}];
    const definition:SubPlanSpec={...one,nodes:[{...one.nodes[0]!,executor:{nodeKind:'swarm_room',fallbackModels:[],
        participantReads:false,allowedTools:['read_entries','commit_blackboard_snapshot','submit_control_signal'],
        settings:{...settings,members,speakingMode:'parallel',maxTurns:1}}}]};
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,{start,read}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]?.status).toBe('completed'),{timeout:12000});
        const requests=model.fetch.mock.calls.map(([,init])=>JSON.parse(String(init?.body)));
        const discussion=requests.filter(request=>String(request.messages[0].content).includes('turn-based collaboration room'));
        expect(discussion).toHaveLength(1);
        expect(discussion[0].tools ?? []).toEqual([]);
        expect(model.calls).toContain('submit_control_signal');
    });
},20000);

it('retries a temporarily unavailable stage session under the same operation',async()=>{
    const admit=RoomExecution.prototype.admit;
    const operations:string[]=[];
    const fault=vi.spyOn(RoomExecution.prototype,'admit').mockImplementation(async function(this:RoomExecution,scope){
        operations.push(scope.operationId);
        await admit.call(this,scope);
        if (operations.length===1) throw Object.assign(Error('Session is not visible yet'),{code:'SESSION_NOT_FOUND'});
    });
    try {
        await withHost({},async({runtime,projectId})=>{
            const {start,read}=await prepared(runtime.roomWorkflows!,projectId,one);
            await runtime.roomWorkflows!.change(start);
            await vi.waitFor(async()=>expect((await read()).invocations).toEqual([
                expect.objectContaining({status:'completed',attemptSeq:1}),
            ]),{timeout:12000});
            expect(operations.length).toBeGreaterThan(1);
            expect(new Set(operations)).toEqual(new Set([operations[0]]));
        });
    } finally {fault.mockRestore();}
},20000);

it.each(['reads','mixed'] as const)('records individual receipts for a %s batch at handoff',async batch=>{
    await withHost({batch},async({runtime,projectId})=>{
        const api=runtime.roomWorkflows!,{scope,start,read}=await prepared(api,projectId,one);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]?.status).toBe('completed'),{timeout:12000});
        const spans=(await api.listAudit({...scope(),limit:50})).filter(span=>span.kind==='tool');
        const payloads=await Promise.all(spans.map(span=>api.readAudit({...scope(),spanId:span.spanId})));
        const tools=payloads.map(entry=>entry.payload.toolExchange);
        expect(tools.find(tool=>tool?.name==='read_entries')?.output).toEqual(batch==='reads'?[]:{error:'ONE_TOOL_PER_HANDOFF_EXCHANGE'});
        expect(tools.filter(tool=>(tool?.output as {error?:string})?.error==='ONE_TOOL_PER_HANDOFF_EXCHANGE')).toHaveLength(batch==='reads'?0:2);
        expect((await read()).snapshots).toHaveLength(1);
    });
},20000);

it('pauses an admitted turn and applies a replayed human steer once in the same Room',async()=>{
    let release=()=>{};
    const pending=new Promise<void>(resolve=>{release=resolve;});
    await withHost({beforeResponse:()=>pending},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, {start,scope,read}=await prepared(api,projectId,one);
        await api.change(start);
        try {
            await vi.waitFor(()=>expect(model.fetch).toHaveBeenCalledTimes(1),{timeout:8000});
            const [before]=(await read()).invocations, invocationId=before!.invocationId;
            await api.change({...scope(),kind:'pauseRunningNode',invocationId});
            expect((await read()).invocations[0]!.status).toBe('paused_human');
            const edit={...scope(),kind:'injectHumanSteerAndResume' as const,invocationId,
                edits:[{title:'Updated premise',body:'Use the audited December figures.',citations:[],supersedes:[]}]};
            const receipt=await api.change(edit);
            expect(receipt.snapshotId).toBeTruthy();
            const ops=getLogger().query({modules:['room-workflow','room']});
            expect(ops).toContainEqual(expect.objectContaining({message:'workflow.command',
                data:expect.objectContaining({operationId:edit.operationId,stage:edit.kind,result:'accepted'})}));
            expect(JSON.stringify(ops)).not.toContain(edit.edits[0]!.body);
            expect(JSON.stringify(ops)).not.toContain('Carry out the assignment using the pinned blackboard');
            expect(await api.change(edit)).toEqual(receipt);
            release();
            await vi.waitFor(async()=>expect((await read()).invocations[0]).toMatchObject({
                status:'completed',invocationId,roomId:before!.roomId}),{timeout:15000});
            const spans=await api.listAudit(scope()), edits=spans.filter(span=>span.kind==='human_edit');
            expect(edits).toHaveLength(1);
            const readSpan=(spanId:string)=>api.readAudit({...scope(),spanId});
            expect((await readSpan(edits[0]!.spanId)).payload).toMatchObject({actorId:'local',humanEdits:edit.edits});
            const payloads=await Promise.all(spans.filter(span=>span.kind==='model').map(span=>readSpan(span.spanId)));
            const prompts=payloads.map(r=>r.payload).filter(p=>p.renderedMessages);
            expect(prompts.some(p=>JSON.stringify(p.renderedMessages).includes(edit.edits[0]!.body))).toBe(true);
            for (const p of prompts) expect(p.renderedPromptHash).toBe(createHash('sha256').update(JSON.stringify(p.renderedMessages)).digest('hex'));
            expect(spans.filter(span=>span.kind==='control')).toHaveLength(1);
        } finally {release();}
    });
},30000);

it('reconciles an admitted turn after permission restoration without sending it twice',async()=>{
    let allowed=true, release=()=>{};
    const pending=new Promise<void>(resolve=>{release=resolve;});
    const authorize=()=>{if (!allowed) throw Object.assign(new Error('Access denied'),{code:'EACCES'});};
    await withHost({authorize,beforeResponse:()=>pending},async({runtime,model,projectId})=>{
        const api=runtime.roomWorkflows!, {start,scope,read}=await prepared(api,projectId,one);
        await api.change(start);
        try {
            await vi.waitFor(()=>expect(model.fetch).toHaveBeenCalledTimes(1),{timeout:8000});
            allowed=false;
            await vi.waitFor(async()=>expect((await read()).invocations[0]!.status).toBe('paused_auth'),{timeout:8000});
            const [before]=(await read()).invocations, restore={...scope(),kind:'resumeAuth' as const,invocationId:before!.invocationId};
            await expect(api.listAudit(scope())).rejects.toMatchObject({code:'EACCES'});
            await expect(api.change(restore)).rejects.toMatchObject({code:'EACCES'});
            release(); allowed=true;
            await api.change(restore);
            await vi.waitFor(async()=>expect((await read()).invocations[0]).toMatchObject({status:'completed',roomId:before!.roomId}),
                {timeout:15000});
            expect(model.calls.filter(call=>call==='commit_blackboard_snapshot')).toHaveLength(1);
            expect(model.calls.filter(call=>call==='submit_control_signal')).toHaveLength(1);
        } finally {allowed=true;release();}
    });
},30000);

it('uses the shared root allowance for discussion and handoff even with a small standalone Room budget',async()=>{
    const unit=one.nodes[0]!;
    if (unit.executor.nodeKind!=='swarm_room') throw Error('fixture');
    const tiny={...unit.executor.settings,tokenBudget:1024,members:unit.executor.settings.members.map(m=>({...m,maxOutputTokens:256}))};
    const definition={...one,nodes:[{...unit,executor:{...unit.executor,settings:tiny}}]};
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, {start,read}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]?.status).toBe('completed'),{timeout:12000});
        const requests=model.fetch.mock.calls.map(([,init])=>JSON.parse(String(init?.body)));
        expect(requests.length).toBeGreaterThan(1);
        for (const req of requests) expect(req.max_tokens ?? req.max_completion_tokens).toBe(32768);
        expect((await read()).budget.reserved).toBe(0);
    });
},20000);

it('admits a CJK workflow handoff when UTF-8 bytes exceed the remaining token budget',async()=>{
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,operationId=randomUUID(),runId=randomUUID(),branchId=runId;
        const limit=4200,definition={...one,policy:{...one.policy,rootTokenBudget:limit}};
        const request={projectId,operationId,runId,branchId,plan:definition,evidenceEntryIds:[],
            initialInput:'请核对事实并记录结论。'.repeat(110)};
        const {confirmDigest}=await api.preview(request);
        await api.change({...request,kind:'start',confirmDigest});
        await vi.waitFor(async()=>{
            const view=await api.readBranch({...request,operationId:randomUUID()});
            expect(view.invocations.find(row=>row.nodeId===one.nodes[0]!.nodeId)?.status).toBe('completed');
            expect(view.budget.reserved).toBe(0);
        },{timeout:12000});
        expect(model.fetch.mock.calls.some(([,init])=>Buffer.byteLength(String(init?.body))>limit)).toBe(true);
    });
},20000);

it.each([
    ['BUDGET_EXCEEDED',{...one,policy:{...one.policy,rootTokenBudget:1}}],
    ['APPROVAL_EXPIRED',{...one,nodes:[{...one.nodes[0]!,checkpointBeforeStart:true}],policy:{...one.policy,approvalTimeoutMs:200}}],
    ['WORKFLOW_TIMEOUT',{...one,nodes:[{...one.nodes[0]!,checkpointBeforeStart:true}],policy:{...one.policy,wallClockTimeoutMs:200}}],
] as const)('blocks with %s before another provider call',async(code,definition)=>{
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, {start,read,scope}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]).toMatchObject({status:'blocked',errorCode:code}),{timeout:8000});
        const row=(await read()).invocations[0]!;
        await expect(api.change({...scope(),kind:'approve',invocationId:row.invocationId,snapshotId:'',confirmDigest:start.confirmDigest}))
            .rejects.toMatchObject({code:'CHECKPOINT_CHANGED'});
        expect(model.fetch).not.toHaveBeenCalled();
    });
},15000);

it('returns HTTP 403 for fresh writes, cached receipts and audit reads after revocation',async()=>{
    let allowed=true;
    const realFetch=globalThis.fetch;
    const authorize=()=>{if (!allowed) throw Object.assign(new Error('read-only'),{code:'EACCES'});};
    await withHost({authorize},async({runtime,projectId,restart,host})=>{
        const api=runtime.roomWorkflows!, {start,scope}=await prepared(api,projectId,{...one,nodes:[{...one.nodes[0]!,checkpointBeforeStart:true}]});
        const receipts=new InMemoryOperationStore({durable:false});
        const createBus=()=>new AppBusApi(Promise.resolve(host()),undefined,false,'admin',receipts);
        let bus=createBus();
        const server=createServer((req,res)=>{void bus.handle(req,res).catch(()=>{res.writeHead(500);res.end();});});
        await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
        const address=server.address() as {port:number}, url='http://127.0.0.1:'+address.port+'/api/v1/bus/';
        const post=(route:string,body:ReturnType<typeof scope>)=>realFetch(url+route,{method:'POST',
            headers:{'Content-Type':'application/json','Idempotency-Key':body.operationId},body:JSON.stringify(body)});
        try {
            const path='command/roomWorkflows.change';
            const accepted=await post(path,start);
            expect(accepted.status).toBe(200);
            expect(await accepted.json()).toMatchObject({status:'succeeded'});
            await bus.close();await restart();
            bus=createBus();
            const read=async()=>{
                const begin=performance.now(), response=await post('query/roomWorkflows.readBranch',scope());
                expect(response.status).toBe(200);
                expect(await response.json()).toMatchObject({invocations:[{status:'waiting_approval'}],snapshots:[]});
                return Math.round((performance.now()-begin)*100)/100;
            };
            const coldMs=await read(),warmMs=await read();
            console.info('workflow.http.read',{coldMs,warmMs,invocations:1,snapshots:0,logicalCalls:1,httpRequests:1});
            expect(Math.max(coldMs,warmMs)).toBeLessThan(5000);
            allowed=false;
            const cached=await realFetch(new URL('/api/v1/operations/'+start.operationId,url));
            expect(cached.status).toBe(403);
            for (const [route,body] of [[path,start],['command/roomWorkflows%2Echange',{...start,...scope()}],
                ...[ 'approve','editBlackboardAndApprove','cancel' ].map(kind=>[path,{...scope(),kind}] as const),
                ['query/roomWorkflows.listAudit',scope()],['query/roomWorkflows.readAudit',{...scope(),spanId:'unknown'}]] as const) {
                const denied=await post(route,body);
                expect(denied.status).toBe(403);
                expect(JSON.stringify(await denied.json())).toContain('FORBIDDEN');
            }
        } finally {allowed=true;await bus.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
    });
},15000);

it('resumes in the same invocation after the model provider rejects its credential',async()=>{
    let status=401;
    await withHost({status:()=>status},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!, {start,read,scope}=await prepared(api,projectId,one);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]).toMatchObject({status:'paused_auth'}),{timeout:9000});
        const [row]=(await read()).invocations;
        status=200;
        await api.change({...scope(),kind:'resumeAuth',invocationId:row!.invocationId});
        await vi.waitFor(async()=>expect((await read()).invocations).toMatchObject([{roomId:row!.roomId,status:'completed'}]),{timeout:10000});
        expect(model.calls.filter(call=>call==='submit_control_signal')).toHaveLength(1);
    });
},25000);

it('drains a late handoff after steering without applying its old control signal',async()=>{
    let calls=0,release=()=>{};
    const waiting=new Promise<void>(resolve=>{release=resolve;});
    await withHost({beforeResponse:async()=>{if (++calls===2) await waiting;}},async({runtime,projectId})=>{
        const api=runtime.roomWorkflows!, {start,read,scope}=await prepared(api,projectId,one);
        await api.change(start);
        try {
            await vi.waitFor(()=>expect(calls).toBe(2),{timeout:8000});
            const [row]=(await read()).invocations, invocationId=row!.invocationId;
            await api.change({...scope(),kind:'pauseRunningNode',invocationId});
            await api.change({...scope(),kind:'injectHumanSteerAndResume',invocationId,
                edits:[{title:'Direction',body:'Recheck the evidence',citations:[],supersedes:[]}]});
            release();
            await vi.waitFor(async()=>expect((await read()).invocations[0]).toMatchObject({status:'completed',roomId:row!.roomId}),{timeout:12000});
            const spans=await api.listAudit(scope());
            expect(spans.filter(span=>span.kind==='control')).toHaveLength(1);
            expect(calls).toBe(4);
        } finally {release();}
    });
},25000);

it('accepts one of 32 concurrent edits to the same checkpoint and replays its receipt',async()=>{
    await withHost({},async({runtime,projectId})=>{
        const api=runtime.roomWorkflows!, {start,scope,read}=await prepared(api,projectId,{...one,
            nodes:[{...one.nodes[0]!,checkpointBeforeStart:true}]});
        await api.change(start);
        const [row]=(await read()).invocations;
        const commands=Array.from({length:32},(_,i)=>({...scope(),kind:'editBlackboardAndApprove' as const,
            invocationId:row!.invocationId,snapshotId:row!.reviewSnapshotId!,confirmDigest:start.confirmDigest,
            edits:[{title:'Reviewed',body:'Decision '+i,citations:[],supersedes:[]}]}));
        const results=await Promise.allSettled(commands.map(command=>api.change(command)));
        const accepted=results.flatMap((result,index)=>result.status==='fulfilled'?[{receipt:result.value,index}]:[]);
        expect(accepted).toHaveLength(1);
        expect(results.filter(result=>result.status==='rejected').every(result=>result.reason.code==='WORKFLOW_NOT_PAUSED')).toBe(true);
        expect(await api.change(commands[accepted[0]!.index]!)).toEqual(accepted[0]!.receipt);
        expect((await api.listAudit(scope())).filter(span=>span.kind==='human_edit')).toHaveLength(1);
    });
},15000);

it('expands a playbook without creating a run and approves only the revalidated pending members',async()=>{
    await withHost({},async({runtime,projectId,model,restart})=>{
        let api=runtime.roomWorkflows!;
        const scope=()=>({projectId,operationId:randomUUID()}),runId=randomUUID(),branchId=randomUUID();
        const playbook={title:'Reviewed roles',policy:plan.policy,stages:[{source:{kind:'template' as const,id:'news-event',settings},checkpoint:true}]};
        const input={playbook,evidenceEntryIds:[],initialInput:'Check the supplied report.\nOriginal source.'};
        const preview=await api.preview({...scope(),...input});
        expect(await api.listRuns({...scope(),includeLegacy:true})).toMatchObject({runs:[],legacyRuns:[]});
        const start={...scope(),runId,branchId,...input,kind:'start' as const,confirmDigest:preview.confirmDigest};
        await expect(api.change({...start,initialInput:'Changed'})).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        await api.change(start);
        const read=()=>api.readBranch({...scope(),runId,branchId}),view=await read(), row=view.invocations.at(-1)!;
        const {entries:[entry],diff}=await api.readSnapshot({...scope(),runId,branchId,snapshotId:row.reviewSnapshotId!});
        expect(diff.added).toContain(entry!.entryId);
        expect(await api.readSource({...scope(),runId,branchId,snapshotId:row.reviewSnapshotId!,blobSha:entry!.provenance.sourceBlobShas![0]!,
            startLine:2,endLine:2})).toMatchObject({lines:['Original source.']});
        const executor={nodeKind:'swarm_room' as const,settings:{...settings,members:settings.members.map(m=>({...m,instructions:'Check December figures'}))},fallbackModels:[]};
        const revision={expectedConfirmDigest:view.confirmDigest,replacements:[{nodeId:row.nodeId,executor}]};
        const revise={...scope(),runId,branchId,invocationId:row.invocationId,revision};
        const next=await api.previewRevision(revise);
        expect(next.confirmDigest).not.toEqual(view.confirmDigest);
        expect((await read()).invocations.at(-1)?.status).toBe('waiting_approval');
        const approve={...scope(),runId,branchId,invocationId:row.invocationId,kind:'approve' as const,snapshotId:row.reviewSnapshotId!,
            confirmDigest:next.confirmDigest,planRevision:revision};
        await expect(api.change({...approve,confirmDigest:view.confirmDigest})).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        const catalog=vi.spyOn(runtime.agentService,'getConnections').mockResolvedValueOnce([]);
        await expect(api.change(approve)).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        catalog.mockRestore();
        expect((await read()).invocations.at(-1)?.status).toBe('waiting_approval');
        const receipt=await api.change(approve);
        expect(await api.change(approve)).toEqual(receipt);
        await vi.waitFor(async()=>expect((await read()).invocations.at(-1)?.status).toBe('completed'),{timeout:12000});
        expect(model.calls.filter(c=>c==='submit_control_signal')).toHaveLength(1);
        api=await restart();
        const spans=await api.listAudit({...scope(),runId});
        const audit=spans.filter(span=>span.kind==='plan_revision');
        expect(audit).toHaveLength(1);
        expect((await api.readAudit({...scope(),runId,spanId:audit[0]!.spanId})).payload).toMatchObject({planRevision:revision,confirmDigest:next.confirmDigest});
        expect((await read()).plan).toEqual(next.resolvedPlan);
        expect(await api.change(approve)).toEqual(receipt);
        expect((await api.listRuns(scope())).runs).toMatchObject([{runId,branchId,title:playbook.title}]);
    });
},30000);

it('freezes selected management materials, fills the session card, and preserves the run across archive and deletion',async()=>{
    await withHost({},async({runtime,restart,host})=>{
        let api=runtime.roomWorkflows!;
        const session=await runtime.superadmin!.createSessionDraft({title:'Source'}),sessionId=session.sessionId;
        const {RoundLog}=await import('@nestos/llm-session');
        const log=new RoundLog(runtime.sessionRepository,sessionId);
        await runtime.sessionRepository.writeAttachment(sessionId,'ledger.txt',new TextEncoder().encode('file evidence').buffer);
        await log.append('main',{id:'r1',sessionId,historyParentIds:[],executions:[],createdAt:Date.now(),origin:'user',status:'completed',
            input:[{role:'user',content:'selected question',attachments:[{name:'ledger.txt',type:'file',source:'ledger.txt'}]}],
            output:[{role:'assistant',content:'selected answer'}]});
        const inspect=()=>api.inspectSession({operationId:randomUUID(),projectId:'root',sessionId,branch:'main',materials:true});
        const catalog=await inspect();
        expect(catalog.options.map(o=>o.kind).sort()).toEqual(['assistant','attachment','round','user']);
        const sel={sessionId,branch:'main',keys:catalog.options.filter(o=>o.kind!=='round').map(o=>o.key)};
        const input={plan:{...plan,nodes:[node('first',[])]},evidenceEntryIds:[],sessionSource:sel};
        const scope=()=>({projectId:'root',operationId:randomUUID()}),runId=randomUUID(),branchId=randomUUID();
        await expect(api.preview({...scope(),...input,projectId:(await runtime.projects.personal()).project.id})).rejects.toMatchObject({code:'EACCES'});
        const preview=await api.preview({...scope(),...input});
        const start={...scope(),...input,kind:'start' as const,runId,branchId,confirmDigest:preview.confirmDigest};
        const changed={...start,sessionSource:{...sel,keys:sel.keys.slice(1)}};
        await expect(api.change(changed)).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        expect((await inspect()).cards).toEqual([]);
        await api.change(start);
        await vi.waitFor(async()=>expect((await inspect()).cards[0]).toMatchObject({runId,branchId,status:'completed',summary:expect.stringContaining('Reviewed evidence')}),{timeout:15000});
        api=await restart();
        const service=host().superadmin!;
        expect((await inspect()).cards).toHaveLength(1);
        await service.setSessionsArchived({sessionIds:[sessionId],operationId:randomUUID(),archived:true});
        await expect(inspect()).rejects.toBeDefined();
        await service.setSessionsArchived({sessionIds:[sessionId],operationId:randomUUID(),archived:false});
        expect((await inspect()).cards).toEqual([]);
        await service.deleteSession(sessionId);
        const read=await api.readBranch({...scope(),runId,branchId});
        const seed=read.snapshots.find(s=>s.producer.nodeId==='$input')!;
        const {entries}=await api.readSnapshot({...scope(),runId,branchId,snapshotId:seed.snapshotId});
        expect(entries.map(e=>e.body).sort()).toEqual(['ledger.txt','selected answer','selected question']);
        const sha=entries.find(e=>e.body==='ledger.txt')!.provenance.sourceBlobShas![0]!;
        expect((await api.readSource({...scope(),runId,branchId,snapshotId:seed.snapshotId,blobSha:sha,startLine:1,endLine:40})).lines).toEqual(['file evidence']);
        expect((await api.listAudit({...scope(),runId})).length).toBeGreaterThan(0);
    });
},35000);

it('forks the same immutable cut after restart and edits only the new branch against a shared budget',async()=>{
    await withHost({},async({runtime,projectId,restart,model})=>{
        let api=runtime.roomWorkflows!;
        const scope=()=>({projectId,operationId:randomUUID()}),runId=randomUUID(),branchId=randomUUID(),other=randomUUID();
        const input={plan:{...plan,nodes:[node('first',[]),{...node('last',['first']),onSignal:[]}]},evidenceEntryIds:[],initialInput:'Shared premise'};
        const {confirmDigest}=await api.preview({...scope(),...input});
        await api.change({...scope(),...input,runId,branchId,confirmDigest,kind:'start'});
        const read=(branch=branchId)=>api.readBranch({...scope(),runId,branchId:branch});
        await vi.waitFor(async()=>expect((await read()).invocations.at(-1)?.status).toBe('waiting_approval'),{timeout:12000});
        const parent=await read(),held=parent.invocations.at(-1)!,snapshotId=held.reviewSnapshotId!;
        const cmd={...scope(),runId,branchId,kind:'fork' as const,snapshotId,newBranchId:other};
        const calls=model.calls.length;
        expect(await api.change(cmd)).toMatchObject({runId,branchId:other});
        api=await restart();
        expect(await api.change(cmd)).toMatchObject({branchId:other});
        const fork=await read(other),approval=fork.invocations.at(-1)!;
        expect(fork.branch.forkPoint).toEqual({branchId,snapshotId});
        expect(fork.snapshots.map(s=>s.snapshotId)).toEqual(parent.snapshots.map(s=>s.snapshotId));
        expect(approval).toMatchObject({status:'waiting_approval',nodeId:'last',reviewSnapshotId:snapshotId});
        expect(approval.roomId).not.toBe(held.roomId);
        expect(model.calls).toHaveLength(calls);
        const board=()=>api.readSnapshot({...scope(),runId,branchId:other,snapshotId});
        const original=(await board()).entries[0]!.entryId;
        await api.change({...scope(),runId,branchId:other,kind:'editBlackboardAndApprove',invocationId:approval.invocationId,snapshotId,
            confirmDigest:fork.confirmDigest,edits:[{title:'Alternate premise',body:'Use branch B',supersedes:[original],citations:[]}]});
        await vi.waitFor(async()=>expect((await read(other)).invocations.at(-1)?.status).toBe('completed'),{timeout:12000});
        expect((await board()).entries[0]?.status).toBe('invalidated');
        expect((await api.readSnapshot({...scope(),runId,branchId,snapshotId})).entries[0]?.status).toBe('active');
        const a=await read(),b=await read(other);
        expect(a.invocations.at(-1)?.status).toBe('waiting_approval');
        expect(a.budget).toEqual(b.budget);expect(a.budget.spent).toBeGreaterThan(parent.budget.spent);
        await expect(api.readSnapshot({...scope(),runId,branchId,snapshotId:b.snapshots.at(-1)!.snapshotId})).rejects.toBeDefined();
    });
},35000);

it('rejects a failed deterministic gate without admitting a model or its dependent',async()=>{
    await withHost({},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,gate:RunnableNode={nodeId:'schema',dependsOn:[],onSignal:[],executor:{
            nodeKind:'deterministic_gate',registeredGateId:'json-schema',entryId:'required-entry',schema:{type:'object',required:['id'],properties:{id:{type:'string'}}}}};
        const {start,read}=await prepared(api,projectId,{...plan,nodes:[gate,{...node('first',['schema']),onSignal:[]}]});
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations).toMatchObject([{nodeId:'schema',status:'blocked',errorCode:'GATE_REJECTED'}]));
        expect(model.calls).toHaveLength(0);
        expect((await read()).budget.spent).toBe(0);
    });
},15000);

it('answers a downstream clarification from pinned upstream evidence inside the same two Rooms',async()=>{
    await withHost({clarify:true},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,definition={...plan,nodes:[node('first',[]),{...node('last',['first']),onSignal:[],checkpointBeforeStart:false}]};
        const {start,read,scope}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations.map(i=>i.status)).toEqual(['completed','completed']),{timeout:15000});
        expect(model.calls.filter(x=>x==='clarification-answer')).toHaveLength(1);
        const view=await read(),last=view.invocations[1]!,boards=await Promise.all(view.snapshots.map(s=>api.readSnapshot({...scope(),snapshotId:s.snapshotId})));
        const entry=boards.flatMap(b=>b.entries).find(e=>e.title==='What was verified?');
        expect(entry).toMatchObject({kind:'evidence',body:'Reviewed evidence',provenance:{invocationId:last.invocationId}});
        expect(entry?.citations.length).toBeGreaterThan(0);
        expect(view.budget.reserved).toBe(0);
    });
},25000);

it('holds a subplan for roster confirmation, then advances the nested gate once on the root ledger',async()=>{
    const child:SubPlanSpec={...plan,title:'Verify evidence',nodes:[{nodeId:'verify',dependsOn:[],onSignal:[],
        executor:{nodeKind:'deterministic_gate',registeredGateId:'evidence-present'}}]};
    await withHost({proposal:child},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,{start,read,scope}=await prepared(api,projectId,{...plan,nodes:[node('first',[])]});
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations[0]?.proposedPlan?.title).toBe(child.title),{timeout:10000});
        const state=await read(),held=state.invocations[0]!,calls=model.calls.length;
        const target={invocationId:held.invocationId,snapshotId:held.reviewSnapshotId!};
        await expect(api.change({...scope(),...target,kind:'approve',confirmDigest:state.confirmDigest})).rejects.toMatchObject({code:'CHECKPOINT_CHANGED'});
        const preview=await api.preview({...scope(),plan:held.proposedPlan!,evidenceEntryIds:[]});
        const cmd={...scope(),...target,kind:'approveSubplan' as const,expectedConfirmDigest:state.confirmDigest,confirmDigest:preview.confirmDigest};
        await expect(api.change({...cmd,confirmDigest:'changed'})).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        await api.change(cmd);await api.change(cmd);
        await vi.waitFor(async()=>expect((await read()).invocations.map(i=>i.status)).toEqual(['completed','completed']));
        expect((await read()).plan.nodes[1]?.nestingDepth).toBe(1);
        expect((await read()).budget).toEqual(state.budget);expect(model.calls).toHaveLength(calls);
        const nested=await api.preview({...scope(),evidenceEntryIds:[],plan:{...plan,nodes:[{nodeId:'nested',dependsOn:[],onSignal:[],
            executor:{nodeKind:'sub_chain',playbookRevisionId:start.confirmDigest}}]}});
        expect(nested.resolvedPlan.nodes.at(-1)?.nestingDepth).toBe(1);
    });
},20000);

it('polls an A2A task after restart, fences binding drift and cancels the next remote task',async()=>{
    const seen:string[]=[],sent:string[]=[],bindings=[{protocol:'A2A' as const,id:'review',project:'root',version:'v1',budgetCap:3000,endpoint:''}];
    let finish=false,denied=true;
    const server=createServer(async(req,res)=>{
        let payload='';for await (const data of req) payload+=data;
        const p=JSON.parse(payload);seen.push(p.method);
        if (p.method==='tasks/get' && denied) {res.writeHead(403);res.end();return;}
        if (p.method==='message/send') sent.push(p.params.message.messageId);
        const state=p.method==='tasks/cancel'?'canceled':finish?'completed':'working';
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{kind:'task',id:'remote-'+sent.length,status:{state},artifacts:[{parts:[{kind:'text',text:'Verified'}]}]}}));
    });
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    bindings[0]!.endpoint='http://127.0.0.1:'+(server.address() as {port:number}).port;
    const external=new NodeWorkflowExternal(bindings,globalThis.fetch);
    try {await withHost({external},async({runtime,restart})=>{
        let api=runtime.roomWorkflows!;
        const definition={...plan,nodes:[{nodeId:'remote',dependsOn:[],onSignal:[],executor:{nodeKind:'external_agent' as const,bindingId:'review',protocol:'A2A' as const}}]};
        const first=await prepared(api,'root',definition);
        bindings[0]!.version='v2';
        await expect(api.change(first.start)).rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        expect(sent).toHaveLength(0);bindings[0]!.version='v1';
        await api.change(first.start);
        await vi.waitFor(()=>expect(seen).toContain('tasks/get'),{timeout:6000});
        await vi.waitFor(async()=>expect((await first.read()).invocations[0]?.status).toBe('paused_auth'));
        const invocationId=(await first.read()).invocations[0]!.invocationId;
        api=await restart();finish=true;denied=false;await api.change(first.start);
        await api.change({...first.scope(),kind:'resumeAuth',invocationId});
        await vi.waitFor(async()=>expect((await api.readBranch(first.scope())).invocations[0]?.status).toBe('completed'),{timeout:8000});
        expect(sent).toHaveLength(1);
        expect((await api.readBranch(first.scope())).budget).toMatchObject({spent:3000,reserved:0});
        finish=false;
        const second=await prepared(api,'root',definition);
        await api.change(second.start);await vi.waitFor(()=>expect(sent).toHaveLength(2));
        await api.change({...second.scope(),kind:'cancel'});
        await vi.waitFor(async()=>expect((await second.read()).invocations[0]?.status).toBe('canceled'),{timeout:6000});
        expect(seen).toContain('tasks/cancel');expect(new Set(sent).size).toBe(2);
    });} finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
},30000);

it('uses the negotiated MCP transport and sends only active board material to the fixed tool',async()=>{
    const calls:string[]=[],server=createServer(async(req,res)=>{
        if (req.method!=='POST') {res.writeHead(405);res.end();return;}
        let raw='';for await (const c of req) raw+=c;
        const p=JSON.parse(raw);calls.push(p.method);
        const result=p.method==='server/discover'?{supportedVersions:['2026-07-28'],capabilities:{tools:{}}}:
            {content:[{type:'text',text:'OK'}],structuredContent:{verified:p.params.name==='review'}};
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{
            resultType:'complete',ttlMs:0,cacheScope:'private',...result}}));
    });
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    try {
        const b={id:'tool',project:'root',version:'1',budgetCap:200,protocol:'MCP' as const,tool:'review',
            endpoint:'http://127.0.0.1:'+(server.address() as {port:number}).port};
        const adapter=new NodeWorkflowExternal([b]),executor={nodeKind:'external_agent' as const,protocol:b.protocol,bindingId:b.id};
        expect(()=>adapter.describe('other',executor)).toThrow('EXTERNAL_BINDING_NOT_FOUND');
        const receipt=await adapter.send({project:'root',executor,operationId:'fixed',signal:AbortSignal.timeout(5000)},[]);
        expect(receipt).toEqual({state:'completed',data:{verified:true}});
        expect(calls.filter(c=>c==='tools/call')).toHaveLength(1);
    } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

it.runIf(process.env.NESTOS_WORKFLOW_BROWSER_BUNDLE && process.env.NESTOS_PLAYWRIGHT_MODULE)('reviews deleted source evidence and forks a real SQLite run through Chromium and AppBus',async()=>{
    const {readFile}=await import('node:fs/promises'),asset=await readFile(process.env.NESTOS_WORKFLOW_BROWSER_BUNDLE!);
    const modulePath=process.env.NESTOS_PLAYWRIGHT_MODULE!,{chromium}=await import(modulePath);
    const browser=await chromium.launch({headless:true,executablePath:process.env.NESTOS_CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage']});
    const cite={entryId:'',blobSha:''};let release=()=>{};const evidenceReady=new Promise<void>(r=>{release=r;});
    try {await withHost({cite,beforeResponse:()=>evidenceReady},async({runtime})=>{
        const api=runtime.roomWorkflows!,scope=()=>({projectId:'root',operationId:randomUUID()}),runId=randomUUID(),branchId=randomUUID();
        const session=await runtime.superadmin!.createSessionDraft({title:'Browser fixture'}),sessionId=session.sessionId;
        const {RoundLog}=await import('@nestos/llm-session');
        await new RoundLog(runtime.sessionRepository,sessionId).append('main',{id:'source',sessionId,historyParentIds:[],executions:[],createdAt:Date.now(),
            origin:'user',status:'completed',input:[{role:'user',content:'Ledger row 17'}],output:[]});
        const {options}=await api.inspectSession({...scope(),sessionId,branch:'main',materials:true});
        const source={sessionId,branch:'main',keys:[options.find(o=>o.kind==='user')!.key]};
        const input={plan:{...plan,nodes:[node('first',[]),{...node('last',['first']),onSignal:[]}]},evidenceEntryIds:[],sessionSource:source};
        const {confirmDigest}=await api.preview({...scope(),...input});
        await api.change({...scope(),runId,branchId,...input,confirmDigest,kind:'start'});
        const read=(branch=branchId)=>api.readBranch({...scope(),runId,branchId:branch});
        try {
            const seed=(await read()).snapshots[0]!;
            const [sourceEntry]=(await api.readSnapshot({...scope(),runId,branchId,snapshotId:seed.snapshotId})).entries;
            cite.entryId=sourceEntry!.entryId;cite.blobSha=sourceEntry!.provenance.sourceBlobShas![0]!;
        } finally {release();}
        await vi.waitFor(async()=>expect((await read()).invocations.at(-1)?.status).toBe('waiting_approval'),{timeout:10000});
        await runtime.superadmin!.deleteSession(sessionId);
        await changeDiscussionGroup(runtime.vfs,{kind:'save',operationId:randomUUID(),id:randomUUID(),revision:0,group:{
            name:'试验核对组',settings:{rules:'Review the premise',maxTurns:2,tokenBudget:56000,conclusionPolicy:'moderator-only'},
            roles:[{alias:'reviewer',displayName:'模板审查员',role:'moderator',instructions:'Verify',maxOutputTokens:512}],
        }});
        const bus=new AppBusApi(Promise.resolve(runtime),undefined,false,'admin',new InMemoryOperationStore({durable:false}));
        const server=createServer((req,res)=>{
            if (req.url?.startsWith('/api/')) {void bus.handle(req,res).catch(()=>{res.writeHead(500);res.end();});return;}
            if (req.url==='/app.js') {res.writeHead(200,{'Content-Type':'text/javascript'});res.end(asset);return;}
            res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end('<!doctype html><body><script src="/app.js"></script></body>');
        });
        await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
        try {
            const page=await browser.newPage(),address=server.address() as {port:number};
            let http=0,logical=0;page.on('request',(r:{url():string})=>{http++;if (r.url().includes('/api/')) logical++;});
            const start=performance.now();
            await page.goto('http://127.0.0.1:'+address.port+'/?'+new URLSearchParams({project:'root',run:runId,branch:branchId}));
            const button=(name:string)=>page.getByRole('button',{name,exact:true});
            await button('原始输入').first().waitFor();
            const interactive=Math.round(performance.now()-start),opening={http,logical};
            await button('原始输入').first().click();
            await page.getByText('其他条目',{exact:true}).click();
            await button('查看原文').first().click();
            await page.locator('pre').filter({hasText:'1  Ledger row 17'}).waitFor();
            const evidence=Math.round(performance.now()-start);
            await button('黑板').first().click();await button('从此快照创建分支').click();
            await page.waitForURL((url:URL)=>url.searchParams.get('branch')!==branchId);
            const fork=new URL(page.url()).searchParams.get('branch')!;
            await button('编辑黑板并批准').first().click();
            await page.getByLabel('修订标题').fill('替代假设');await page.getByLabel('修订内容').fill('Review with branch B input');
            await page.getByRole('checkbox',{name:'Ledger row 17',exact:true}).check();
            await button('编辑黑板并批准').last().click();
            await vi.waitFor(async()=>expect((await read(fork)).invocations.at(-1)?.status).toBe('completed'),{timeout:12000});
            await button('对比最终黑板').click();
            await page.locator('.room-workflow-comparison').getByText('Reviewed evidence',{exact:true}).waitFor();
            expect((await read()).invocations.at(-1)?.status).toBe('waiting_approval');
            const reviewing=performance.now();
            await button('黑板').first().click();
            await page.getByText('存在争议',{exact:true}).first().waitFor();
            await button('核验证据 · Ledger row 17').first().click();
            await page.locator('aside mark').filter({hasText:'Ledger row 17'}).waitFor();
            const disputedEvidenceMs=Math.round(performance.now()-reviewing);
            expect(disputedEvidenceMs).toBeLessThan(30000);
            console.info('workflow.browser',{interactiveMs:interactive,evidenceMs:evidence,disputedEvidenceMs,...opening,branches:2});
            expect(interactive).toBeLessThan(5000);expect(opening.logical).toBeLessThan(30);expect(evidence).toBeLessThan(30000);
            const testUrl='http://127.0.0.1:'+address.port+'/?project=root&discussion=new';
            const before={http,logical,start:performance.now()};
            await page.goto(testUrl);
            await button('开始讨论').waitFor();
            const simple={ms:Math.round(performance.now()-before.start),http:http-before.http,logical:logical-before.logical};
            await page.getByLabel('讨论主题').fill('单蜂群扩展验收');
            const roster=page.getByRole('list',{name:'讨论成员'});
            await page.getByLabel('选择讨论组').selectOption({label:'方案评审'});
            await roster.getByText('系统架构',{exact:true}).waitFor();
            await page.getByLabel('选择讨论组').selectOption({label:'试验核对组'});
            await roster.getByText('模板审查员 · 主持人',{exact:true}).waitFor();
            expect(await roster.getByText('系统架构',{exact:true}).count()).toBe(0);
            await page.getByText('编辑成员',{exact:true}).click();
            await page.locator('.room-chain-member-editor input').fill('本次审查员');
            await roster.getByText('本次审查员 · 主持人',{exact:true}).waitFor();
            await button('开始讨论').click();
            await page.waitForURL((url:URL)=>url.searchParams.get('discussion')!=='new');
            const roomId=new URL(page.url()).searchParams.get('discussion')!;
            await vi.waitFor(async()=>expect(await runtime.roomBackend!.readRoom!({...scope(),roomId})).toMatchObject({activeOperationId:undefined,
                settings:{members:[expect.objectContaining({alias:'reviewer',displayName:'本次审查员',role:'moderator'})]},
                workflow:{budget:{limit:56000}},artifacts:[expect.objectContaining({name:'Fixture decision'})]}),{timeout:12000});
            await page.locator('.room__artifact-title').filter({hasText:'Fixture decision'}).waitFor();
            expect(await page.locator('.room-workflow-progress').count()).toBe(0);
            await button('延续下游阶段').click();
            await page.getByLabel('选择讨论组').selectOption({label:'方案评审'});
            await roster.getByText('系统架构',{exact:true}).waitFor();
            await page.getByLabel('先确认上游黑板，再启动此阶段').check();
            await button('核对各阶段成员').click();
            await button('确认并启动下游').click();
            await page.waitForURL((url:URL)=>url.searchParams.get('run')===roomId);
            await page.locator('.room-workflow-progress button').first().click();
            await page.locator('.room-workflow-discussion .room__chat').waitFor();
            expect((await api.readBranch({...scope(),runId:roomId})).invocations.at(-1)?.status).toBe('waiting_approval');
            expect(simple.ms).toBeLessThan(5000);expect(simple.logical).toBeLessThan(30);
            console.info('workflow.discussion.browser',simple);
        } finally {await bus.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
    });} finally {await browser.close();}
},60000);

it('cancels an admitted clarification and fences late evidence',async()=>{
    let release=()=>{};const pending=new Promise<void>(r=>{release=r;});
    await withHost({clarify:true,onClarification:()=>pending},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,definition={...plan,nodes:[node('first',[]),{...node('last',['first']),onSignal:[],checkpointBeforeStart:false}]};
        const {start,read,scope}=await prepared(api,projectId,definition);
        try {
            await api.change(start);await vi.waitFor(()=>expect(model.calls).toContain('clarification-answer'),{timeout:10000});
            await api.change({...scope(),kind:'cancel'});release();
            await vi.waitFor(async()=>expect((await read()).invocations.at(-1)?.status).toBe('canceled'),{timeout:10000});
            const view=await read(),boards=await Promise.all(view.snapshots.map(s=>api.readSnapshot({...scope(),snapshotId:s.snapshotId})));
            expect(view.budget.reserved).toBe(0);expect(boards.flatMap(b=>b.entries).some(e=>e.title==='What was verified?')).toBe(false);
        } finally {release();}
    });
},25000);

it('runs twenty independent stages under a provider concurrency limit of two',async()=>{
    const limit={rpm:1000,tpm:4000000,slots:2},previous=process.env.NESTOS_WORKFLOW_MODEL_LIMITS;
    process.env.NESTOS_WORKFLOW_MODEL_LIMITS=JSON.stringify({global:limit,project:limit});
    try {await withHost({flood:true},async({runtime,projectId,model})=>{
        const definition={...plan,nodes:Array.from({length:20},(_,i)=>node('worker-'+i,[])),policy:{...plan.policy,maxConcurrency:20,rootTokenBudget:4000000}};
        const api=runtime.roomWorkflows!,{start,read}=await prepared(api,projectId,definition);
        await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations.filter(i=>i.status==='completed')).toHaveLength(20),{timeout:90000,interval:300});
        expect(model.pressure().peak).toBeLessThanOrEqual(2);expect(model.pressure().throttled).toBe(0);
        expect((await read()).budget.reserved).toBe(0);
    });} finally {if (previous===undefined) delete process.env.NESTOS_WORKFLOW_MODEL_LIMITS;else process.env.NESTOS_WORKFLOW_MODEL_LIMITS=previous;}
},100000);

it('enforces the root nesting policy before asking for a child approval',async()=>{
    const child:SubPlanSpec={...plan,nodes:[node('child',[])]};
    await withHost({proposal:child},async({runtime,projectId,model})=>{
        const api=runtime.roomWorkflows!,definition={...plan,nodes:[node('first',[])],policy:{...plan.policy,maxDepth:0}};
        const {start,read}=await prepared(api,projectId,definition);await api.change(start);
        await vi.waitFor(async()=>expect((await read()).invocations).toMatchObject([{status:'blocked',errorCode:'SUBPLAN_DEPTH_EXCEEDED'}]),{timeout:8000});
        const request=JSON.parse(String(model.fetch.mock.calls.at(-1)?.[1]?.body));
        const signals=request.tools[0].function.parameters.oneOf.map((item:{properties:{signal:{const:string}}})=>item.properties.signal.const);
        expect(signals).toEqual(['PASS','BLOCKED']);
    });
},15000);

it('restores the benchmark without material files, rejects changed input, and holds the second scripted revision',async()=>{
    const script=oversellingScript();
    await withHost({script},async({runtime})=>{
        const api=runtime.roomWorkflows!,fs=await runtime.vfs.openFileSystem('/home/admin/notes');
        const recovery=new NestosInitialFiles(runtime.commandBus,fs,undefined,swarmRecovery(runtime.vfs,fs)),ids=['demo:order'];
        const scope={projectId:'root',runId:randomUUID(),branchId:randomUUID()},op=()=>({...scope,operationId:randomUUID()});
        const request={benchmark:{scenario:'revision' as const,connectionId:'review',modelId:'model'},evidenceEntryIds:[],
            initialInput:'QPS SECRET_CANARY_TOKEN_9981'};
        await expect(api.preview({...op(),...request})).rejects.toMatchObject({code:'BENCHMARK_RESTORE_REQUIRED'});
        expect((await recovery.restore(ids)).map(r=>r.status)).toEqual(ids.map(()=>'restored'));
        expect(await fs.driver.exists('/multi-swarm-demo')).toBe(false);
        const preview=await api.preview({...op(),...request});
        expect((await recovery.restore(ids)).every(r=>r.status==='preserved')).toBe(true);
        await expect(api.change({...op(),...request,initialInput:'A changed constraint',kind:'start',confirmDigest:preview.confirmDigest}))
            .rejects.toMatchObject({code:'CONFIRM_DIGEST_DRIFT'});
        const {confirmDigest}=await api.preview({...op(),...request});
        await api.change({...op(),...request,kind:'start',confirmDigest});
        await vi.waitFor(async()=>{
            const view=await api.readBranch(op()),rows=view.invocations.filter(i=>i.nodeId==='Swarm_Architect');
            expect(view.invocations.map(i=>[i.nodeId,i.status,i.errorCode])).toContainEqual(['Swarm_Critic','waiting_approval','MAX_ITERATIONS_REACHED']);
            expect(rows).toHaveLength(2);
            expect(rows[0]!.roomId).not.toBe(rows[1]!.roomId);
            expect(rows[1]!.revisionFocusIds).toEqual(['oq_01']);
            expect(view.invocations.some(i=>i.nodeId==='Gate_CitationCheck')).toBe(false);
        },{timeout:70000,interval:200});
        script.assertComplete();
        expect(JSON.stringify(getLogger().query({}))).not.toContain('SECRET_CANARY_TOKEN_9981');
        const view=await api.readBranch(op()),architect=view.invocations.find(i=>i.nodeId==='Swarm_Architect')!;
        const spans=await api.listAudit({...op(),invocationId:architect.invocationId,kind:'model',limit:100});
        const ordered=[...spans].filter(s=>s.operationId.endsWith('-response')).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
        const report=await api.readAudit({...op(),spanId:ordered[1]!.spanId,withContext:true});
        expect(JSON.stringify(report.payload.modelOutput)).toContain('库存表已强制乐观锁');
        expect(report.context?.request?.renderedPromptHash).toBe(createHash('sha256').update(JSON.stringify(report.context?.request?.renderedMessages)).digest('hex'));
        expect(report.context?.request?.modelParameters).toMatchObject({model:'model',temperature:0.2});
        expect(report.context?.diff?.added).toContain('clm_01');
        expect(script.calls.filter(c=>c.nodeId==='Swarm_Architect' && c.attemptSeq===2).flatMap(c=>c.tools))
            .toEqual(['read_entries','commit_blackboard_snapshot','submit_control_signal']);
    });
},85000);

it('adds the order demo prompt and both rosters to an existing guide and uses it for a management proposal', async () => {
    await withHost({}, async ({runtime, model}) => {
        const notes = await runtime.vfs.openFileSystem('/home/admin/notes');
        const old = '# 星云智造投委会尽调\n\n> 请创建「星云智造 AI 投委会尽职调查战情室」\n\n已有自定义备注\n';
        await notes.driver.createFile({name:'蜂群编排.md',parentPath:'/demo',recursive:true,content:old});
        const recovery = swarmRecovery(runtime.vfs, notes);
        expect(await recovery.restore('demo:order')).toBe(true);
        expect(await recovery.restore('demo:order')).toBe(false);
        const guide = String(await notes.driver.readContent('/demo/蜂群编排.md',{encoding:'utf-8'}));
        expect(guide.startsWith(old)).toBe(true);
        expect(guide).toContain('防超卖 · 取证');
        expect(guide).toContain('星云智造 · 财务法证');
        expect(await notes.driver.exists('/multi-swarm-demo')).toBe(false);
        const topic = guide.split('\n').find(line => line.startsWith('> 请创建「大促防超卖」'))!.slice(2);
        const manager = runtime.superadmin!;
        const {sessionId} = await manager.createSessionDraft({title:'防超卖演示'});
        const tool = createSuperadminTools(()=>manager).find(item=>item.meta.id==='superadmin_propose_swarm')!;
        const proposal = JSON.parse(await tool.invoke({mode:'chain', demo:'order-review', groupIds:[], title:'大促防超卖', topic},
            {sessionId,abortSignal:new AbortController().signal} as never) as string);
        const record = await manager.getConfirmation(proposal.requestId);
        expect(record?.params.swarm).toMatchObject({demoBudget:400000, request:{initialInput:topic, benchmark:{scenario:'revision'}}});
        expect(proposal.roster).toEqual(expect.arrayContaining(['取证','方案设计','红队评审','决策汇总']
            .map(name=>expect.stringContaining('防超卖 · '+name))));
        expect(model.fetch).not.toHaveBeenCalled();
    });
},20000);

it('confines the benchmark coordinator to catalog discovery and an unstarted proposal',async()=>{
    const {ScriptedMockLLM}=await import('../../../backend/app-core/tests/fixtures/mock-llm-script');
    const script=new ScriptedMockLLM(['list_swarms','list_playbooks','propose_chain_plan'].map((name,i)=>({
        match:{nodeId:'Coordinator_Main',attemptSeq:1,turn:i+1},emitToolCalls:[{name,args:i===2?{playbookId:'evidence-design',reason:'先取证再设计。'.repeat(200)}:{}}],
    })));
    await withHost({script},async({runtime})=>{
        const fs=await runtime.vfs.openFileSystem('/home/admin/notes'),api=runtime.roomWorkflows!;
        await swarmRecovery(runtime.vfs,fs).restore('demo:order');
        const base={projectId:'root',runId:randomUUID(),branchId:randomUUID()},scope=()=>({...base,operationId:randomUUID()});
        const input={benchmark:{scenario:'proposal' as const,connectionId:'review',modelId:'model'},evidenceEntryIds:[]};
        const {confirmDigest}=await api.preview({...scope(),...input});
        await api.change({...scope(),...input,kind:'start',confirmDigest});
        await vi.waitFor(async()=>{
            const rows=(await api.readBranch(scope())).invocations.filter(i=>i.nodeId!=='$input');
            expect(rows).toHaveLength(1);
            expect(rows[0]?.errorCode).toBe('SUBPLAN_CONFIRMATION_REQUIRED');
            expect(rows[0]?.proposedPlan?.nodes.map(n=>n.nodeId)).toEqual(['Swarm_Evidence','Swarm_Architect','Gate_CitationCheck','Swarm_Synthesizer']);
        },{timeout:12000});
        script.assertComplete();
    });
},20000);

it('accepts a clarification only with a verbatim cited source and records the exact replay-window line',async()=>{
    const {groundedFinding}=await import('../../../backend/app-core/src/rooms/workflow-clarification-sources');
    const records=[{id:'payment',title:'Webhooks',body:'// retries\nconst replay = 900;',blobSha:'a'.repeat(64),startLine:18}];
    const result=groundedFinding(JSON.stringify({entryId:'payment',quote:'const replay = 900;'}),records,'Window?');
    expect(result).toMatchObject({kind:'evidence',ids:['payment'],lines:[{entryId:'payment',startLine:19,endLine:19}]});
    for (const text of ['资料不足','{}','{"entryId":"payment","quote":"9000 seconds"}'])
        expect(groundedFinding(text,records,'Window?')).toMatchObject({kind:'open_question',ids:[],lines:[]});
});

it('proposes management swarms with frozen member rosters and creates only after confirmation', async () => {
    await withHost({}, async ({runtime}) => {
        const manager = runtime.superadmin!, api = runtime.roomWorkflows!;
        const {sessionId} = await manager.createSessionDraft({title: 'Swarm requests'});
        const source = {projectId: 'root', sessionId, branch: 'main', operationId: randomUUID()};
        const context = await manager.conversationContext(sessionId);
        expect(context?.managedToolIds).toEqual(expect.arrayContaining(['superadmin_list_discussion_groups', 'superadmin_propose_swarm']));
        expect(await manager.listDiscussionGroups(sessionId)).toContainEqual(expect.objectContaining({id: 'debate'}));
        for (const [mode, groupIds] of [['discussion', ['debate']], ['chain', ['public-issue', 'debate']]] as const) {
            const choice = {mode, groupIds: [...groupIds], title: mode, topic: 'Review the bounded test scenario'};
            const proposal = await manager.proposeSwarm(sessionId, choice, new AbortController().signal);
            const pending = (await manager.getConfirmation(proposal.requestId))!;
            expect(proposal.roster).toHaveLength(groupIds.length);
            expect((await manager.proposeSwarm(sessionId, choice, new AbortController().signal)).requestId).toBe(proposal.requestId);
            expect((await api.inspectSession(source)).cards.some(card => card.title === mode)).toBe(false);
            const receipt = await manager.confirmAction({requestId: proposal.requestId, expectedDigest: pending.digest});
            expect(receipt).toMatchObject({status: 'succeeded', items: [{runId: pending.operationId}]});
            const view = await api.readBranch({...source, runId: pending.operationId, branchId: pending.operationId});
            expect(view.plan.nodes).toHaveLength(groupIds.length);
            expect(view.budget.limit).toBe(mode === 'discussion' ? 32_000 : 232_000);
            expect(view.plan.nodes[0]?.lifecycleMode).toBe(mode === 'discussion' ? 'interactive' : undefined);
            expect((await api.inspectSession(source)).cards).toEqual(expect.arrayContaining([expect.objectContaining({runId: pending.operationId})]));
        }
    });
},35000);

it('restores the IC demo and previews the described graph from a management session', async () => {
    await withHost({},async({runtime,model})=>{
        const manager=runtime.superadmin!,api=runtime.roomWorkflows!;
        const {sessionId}=await manager.createSessionDraft({title:'IC demo'});
        const choice={mode:'chain',groupIds:[],demo:'ic-due-diligence',title:'星云智造',topic:'请创建星云智造投委会尽调演示，先给我确认卡。'};
        const tool=createSuperadminTools(()=>manager).find(item=>item.meta.id==='superadmin_propose_swarm')!;
        const propose=async()=>JSON.parse(await tool.invoke(choice,{sessionId,abortSignal:new AbortController().signal} as never) as string);
        await expect(propose()).rejects.toMatchObject({code:'IC_DEMO_RESTORE_REQUIRED'});
        const notes=await runtime.vfs.openFileSystem('/home/admin/notes');
        const recovery=new NestosInitialFiles(runtime.commandBus,notes,undefined,swarmRecovery(runtime.vfs,notes));
        expect((await recovery.list()).filter(row=>row.group==='icDemo').map(row=>row.id)).toEqual(['demo:ic']);
        expect(await recovery.restore(['demo:ic'])).toMatchObject([{status:'restored'}]);
        expect(await recovery.restore(['demo:ic'])).toMatchObject([{status:'preserved'}]);
        expect((await manager.listSwarmGroups()).filter(row=>row.id.startsWith('demo-ic-'))).toHaveLength(7);
        const guide=String(await notes.driver.readContent('/demo/蜂群编排.md',{encoding:'utf-8'}));
        choice.topic=guide.split('\n').find(line=>line.startsWith('> '))!.slice(2);
        expect(choice.topic).toContain('先给我确认卡');
        const {requestId,roster}=await propose();
        const record=(await manager.getConfirmation(requestId))!;
        expect(roster).toHaveLength(8);
        expect(record.params.swarm).toMatchObject({demoBudget:450000,request:{initialInput:choice.topic,benchmark:{scenario:choice.demo}}});
        const {request}=record.params.swarm as {request:Omit<Parameters<typeof api.preview>[0],'operationId'>};
        const preview=()=>api.preview({...request,operationId:randomUUID()});
        const {resolvedPlan,confirmDigest}=await preview();
        expect(resolvedPlan.nodes.filter(row=>row.dependsOn.length===0).map(row=>row.nodeId))
            .toEqual(['Swarm_Fin_Audit','Swarm_Legal_DD','Swarm_Tech_DD']);
        expect(roster[0]).toContain('星云智造 · 财务法证');
        expect(resolvedPlan.nodes[0]?.executor).toMatchObject({participantReads:true,settings:{maxTurns:2,rules:expect.stringContaining('原始文件 citationLines')},
            allowedTools:expect.arrayContaining(['read_repo_file','read_entries'])});
        const reducer=resolvedPlan.nodes.find(row=>row.nodeId==='Reducer_CrossCheck')?.executor;
        expect(reducer).toMatchObject({participantReads:false,settings:{maxTurns:1,rules:expect.stringContaining('省略 citationLines')},
            allowedTools:expect.arrayContaining(['read_entries'])});
        expect(reducer?.nodeKind==='swarm_room' && reducer.allowedTools).not.toContain('read_repo_file');
        expect(resolvedPlan.nodes.find(row=>row.nodeId==='Swarm_Deal_Structuring')?.checkpointBeforeStart).toBe(true);
        expect(resolvedPlan.nodes.find(row=>row.nodeId==='Swarm_IC_RedTeam')?.onSignal).toMatchObject([{signal:'REVISE',maxIterations:2}]);
        const finance = await discussionGroups(runtime.vfs, {kind:'history',id:'demo-ic-swarm-fin-audit',operationId:randomUUID()});
        if (finance.kind!=='history' || !finance.entry.group) throw Error('DEMO_GROUP_NOT_INSTALLED');
        await changeDiscussionGroup(runtime.vfs,{...finance.entry,kind:'save',operationId:randomUUID(),
            group:{...finance.entry.group,roles:finance.entry.group.roles.map(role=>({...role,displayName:'核验 '+role.displayName}))}});
        const revised = await preview();
        expect(revised.confirmDigest).not.toBe(confirmDigest);
        expect(revised.resolvedPlan.nodes[0]?.executor).toMatchObject({settings:{members:[expect.objectContaining({displayName:'核验 审计主持人'}),expect.anything(),expect.anything()]}});
        await recovery.restore(['demo:ic']);
        expect(model.fetch).not.toHaveBeenCalled();
        await expect(manager.confirmAction({requestId,expectedDigest:record.digest})).resolves.toMatchObject({status:'succeeded'});
        expect((await api.readBranch({projectId:'root',runId:record.operationId,operationId:randomUUID()})).plan.nodes).toHaveLength(8);
    });
},25000);

it('restores built-in and installed demo roles to factory settings and retains the edited version', async () => {
    await withHost({}, async ({runtime}) => {
        const notes = await runtime.vfs.openFileSystem('/home/admin/notes');
        const recovery = swarmRecovery(runtime.vfs, notes);
        await recovery.restore('demo:ic');
        await recovery.restore('demo:order');
        const read = () => discussionGroups(runtime.vfs, {kind:'catalog', operationId:randomUUID()});
        const entries = (await read()) as Extract<Awaited<ReturnType<typeof read>>, {kind:'catalog'}>;
        expect(entries.entries.filter(entry => entry.id.startsWith('demo-order-'))).toHaveLength(4);
        const entry = entries.entries.find(row => row.id==='demo-ic-swarm-fin-audit')!;
        const group = {...entry.group!, name:'Edited finance team'};
        const change = (id:string, revision:number) => changeDiscussionGroup(runtime.vfs, {id, revision, group, kind:'save', operationId:randomUUID()});
        await change(entry.id, entry.revision);
        await change('debate', 0);
        const custom = await change(randomUUID(), 0);
        expect(await recovery.restore('discussion:factory')).toBe(true);
        const history = await discussionGroups(runtime.vfs, {kind:'history', id:entry.id, version:entry.revision+1, operationId:randomUUID()});
        expect(history).toMatchObject({entry:{group:entry.group},previous:group});
        expect(await read()).toMatchObject({entries:expect.arrayContaining([custom])});
        expect(await discussionGroups(runtime.vfs, {kind:'history', id:'debate', operationId:randomUUID()})).toMatchObject({entry:{group:null}});
        expect(await recovery.restore('discussion:factory')).toBe(false);
    });
},15000);

it('repreviews a management swarm in the chosen project before approval', async () => {
    await withHost({}, async ({runtime, projectId}) => {
        const manager = runtime.superadmin!, api = runtime.roomWorkflows!;
        const {sessionId} = await manager.createSessionDraft({title: 'Choose a project'});
        const choice = {mode: 'discussion' as const, groupIds: ['debate'], title: 'Review the plan', topic: 'Review a synthetic release'};
        const {requestId} = await manager.proposeSwarm(sessionId, choice, new AbortController().signal);
        const initial = (await manager.getConfirmation(requestId))!;
        const retarget = (id: string, expectedDigest: string, extra?: {rootTokenBudget?: number; groupIds?: string[]}) =>
            manager.repreviewSwarmProject({requestId, expectedDigest, projectId: id, ...extra});
        expect((await manager.listSwarmProjects()).map(project => project.id)).toEqual(expect.arrayContaining(['root', projectId]));
        expect((await manager.listSwarmGroups()).map(group => group.id)).toEqual(expect.arrayContaining(['debate', 'review']));
        const moved = await retarget(projectId, initial.digest, {rootTokenBudget: 96_000, groupIds: ['review']});
        expect(moved.params.swarm).toMatchObject({request: {playbook: {policy: {rootTokenBudget: 96_000}}}});
        await expect(retarget(projectId, moved.digest, {rootTokenBudget: 500})).rejects.toMatchObject({code: 'EINVAL'});
        await expect(retarget(projectId, moved.digest, {groupIds: ['debate', 'review']})).rejects.toMatchObject({code: 'EINVAL'});
        const restored = await retarget('root', moved.digest);
        expect(restored.params.swarm).toMatchObject({request: {playbook: {policy: {rootTokenBudget: 96_000}}}});
        expect(restored.digest).not.toBe(initial.digest);
        expect(restored.params.swarm).toMatchObject({request: {sessionSource: {sessionId, branch: 'main'}}});
        const pending = await retarget(projectId, restored.digest);
        expect(pending).toMatchObject({requestId, status: 'pending', operationId: initial.operationId, items: [{target: {id: projectId}}]});
        expect(pending.params.swarm).toMatchObject({request: {projectId, initialInput: choice.topic}, roster: [expect.any(String)]});
        expect(pending.params.swarm).not.toHaveProperty('request.sessionSource');
        const scope = (id: string) => ({projectId: id, operationId: randomUUID()});
        const stale = {requestId, expectedDigest: initial.digest};
        await expect(manager.confirmAction(stale)).rejects.toMatchObject({code: 'ECONFLICT'});
        await expect(retarget('root', initial.digest)).rejects.toMatchObject({code: 'ECONFLICT'});
        expect((await api.listRuns(scope(projectId))).runs).toHaveLength(0);
        const receipt = await manager.confirmAction({requestId, expectedDigest: pending.digest});
        expect(receipt).toMatchObject({status: 'succeeded', items: [{runId: pending.operationId, target: {id: projectId},
            resultUrl: expect.stringContaining(`/workbench/${projectId}/swarm/`)}]});
        const run = {runId: pending.operationId, branchId: pending.operationId};
        expect((await api.readBranch({...scope(projectId), ...run})).plan.nodes).toHaveLength(1);
        expect((await api.listRuns(scope('root'))).runs).toHaveLength(0);
    });
}, 35000);

it('streams two parallel member replies before either model call finishes', async () => {
    const {promise,resolve}=Promise.withResolvers<void>();
    await withHost({pauseStream:()=>promise}, async ({runtime,projectId,model}) => {
        const roomId=randomUUID(), scope=()=>({projectId,roomId,operationId:randomUUID()});
        const rooms=runtime.roomBackend!;
        const parallel={...settings,speakingMode:'parallel' as const,members:[settings.members[0]!,{...settings.members[0]!,alias:'critic'}]};
        await rooms.changeRoom!({...scope(),kind:'save',settings:parallel,revision:0});
        try {
            await rooms.changeRoom!({...scope(),kind:'send',text:'Review the synthetic example'});
            const started=await vi.waitFor(async()=>{
                const room=await rooms.readRoom!(scope());
                expect(model.fetch).toHaveBeenCalledTimes(2);
                expect(room.reason).toBe('running');
                expect(room.messages.map(message=>message.speaker)).toEqual(['user']);
                expect(room.liveMessages?.map(({speaker,text})=>({speaker,text}))).toEqual([
                    {speaker:'reviewer',text:expect.stringMatching(/^Discussion/)},{speaker:'critic',text:expect.stringMatching(/^Discussion/)},
                ]);
                expect(room.workflow!.budget.reserved).toBeLessThanOrEqual(settings.tokenBudget);
                return room.liveMessages!.map(message=>message.id);
            },{timeout:12000});
            resolve();
            await vi.waitFor(async()=>{
                const room=await rooms.readRoom!(scope());
                expect(room.reason).toBe('concluded');
                expect(room.liveMessages).toBeUndefined();
                expect(room.messages.slice(1).map(message=>message.id)).toEqual(started);
                expect(room.workflow?.budget).toEqual({limit:settings.tokenBudget,spent:50,reserved:0});
            },{timeout:12000});
        } finally {resolve();}
    });
},30000);

it('feeds member tool results back to the model and publishes only its contribution', async () => {
    await withHost({discussionRead:true}, async ({runtime, projectId, model}) => {
        const roomId=randomUUID();
        const scope=()=>({projectId,roomId,operationId:randomUUID()});
        const roomApi=runtime.roomBackend!, api=runtime.roomWorkflows!;
        const definition:SubPlanSpec={...plan,nodes:[{...node('stage-1',[]),lifecycleMode:'interactive'}],
            policy:{...plan.policy,rootTokenBudget:settings.tokenBudget}};
        const input={...scope(),runId:roomId,branchId:roomId,plan:definition,evidenceEntryIds:[],initialInput:'Synthetic premise: the release passed QA.'};
        const {confirmDigest}=await api.preview(input);
        const command={...input,kind:'start' as const,confirmDigest};
        await api.change(command);
        await vi.waitFor(async()=>{
            const room=await roomApi.readRoom!(scope());
            expect(room.reason).toBe('concluded');
            expect(room.messages.map(message=>message.text)).toEqual([input.initialInput,'Review the premise before drawing conclusions.']);
            expect(room.workflow?.budget).toEqual({limit:settings.tokenBudget,spent:50,reserved:0});
        },{timeout:15000});
        await api.change(command);
        expect(model.fetch).toHaveBeenCalledTimes(2);
        const before=await roomApi.readRoom!(scope());
        await roomApi.changeRoom!({...scope(),kind:'save',revision:before.revision,settings:{...before.settings,tokenBudget:32000}});
        const run=await api.readBranch({...scope(),runId:roomId,branchId:roomId});
        expect(run.plan.nodes.map(item=>item.nodeId)).toEqual(['stage-1']);
        await roomApi.changeRoom!({...scope(),kind:'continue'});
        await vi.waitFor(async()=>{
            const room=await roomApi.readRoom!(scope());
            expect(room.reason).toBe('concluded');
            expect(room.messages.at(-1)?.text).toBe('Review the premise before drawing conclusions.');
            expect(room.workflow?.budget).toEqual({limit:32000,spent:100,reserved:0});
        },{timeout:15000});
    });
},45000);

it('grows an interactive room in place, fences stale confirmation, and forks the sealed discussion on the same ledger',async()=>{
    await withHost({},async({runtime,projectId,model,host,restart})=>{
        let api=runtime.roomWorkflows!;
        const roomId=randomUUID(),scope=()=>({projectId,roomId,operationId:randomUUID()});
        const roomApi=()=>host().roomBackend!;
        const opened=await roomApi().changeRoom!({...scope(),kind:'save',settings,revision:0});
        expect(opened.workflow).toMatchObject({runId:roomId,branchId:roomId,stageCount:1,lifecycleMode:'interactive'});
        const prompt='TRANSCRIPT_ONLY_TURN',evidence='BOARD_ONLY_DECISION';
        await roomApi().changeRoom!({...scope(),kind:'send',text:prompt});
        await vi.waitFor(async()=>expect((await roomApi().readRoom!(scope())).activeOperationId).toBeUndefined(),{timeout:12000});
        const live=await roomApi().readRoom!(scope());
        expect(live.workflow?.invocationId).toBe(opened.workflow!.invocationId);
        expect(live.workflow!.budget.spent).toBeGreaterThan(0);
        const artifact=async (revision:number,content:string)=>roomApi().changeRoom!({...scope(),kind:'artifact',revision,name:'Decision',content});
        const draft=await artifact(live.revision,evidence);
        const request={...scope(),runId:roomId,branchId:roomId,revision:draft.revision,stages:[{source:{kind:'room' as const,id:roomId}}]};
        const earlier=await api.previewAppend(request);
        const requirement={sourceNodeId:earlier.resolvedPlan.nodes[0]!.nodeId,slotIds:['archive'],optional:true};
        const staged={...request.stages[0]!,inputContract:{requirements:[requirement]}};
        const linked=await api.previewAppend({...request,stages:[staged]});
        expect(linked.resolvedPlan.nodes[1]?.dependsOn).toEqual([requirement.sourceNodeId]);
        expect(linked.confirmDigest).not.toEqual(earlier.confirmDigest);
        const revised=await artifact(draft.revision,evidence+' updated');
        await expect(api.change({...request,kind:'appendStage',confirmDigest:earlier.confirmDigest})).rejects.toMatchObject({code:'ROOM_CUT_CHANGED'});
        const current={...request,revision:revised.revision,operationId:randomUUID()};
        const preview=await api.previewAppend(current),command={...current,kind:'appendStage' as const,confirmDigest:preview.confirmDigest};
        const accepted=await api.change(command);
        expect(await api.change(command)).toEqual(accepted);
        await expect(api.change({...command,operationId:randomUUID()})).rejects.toMatchObject({code:'WORKFLOW_ALREADY_EXTENDED'});
        await expect(roomApi().changeRoom!({...scope(),kind:'send',text:'Late message'})).rejects.toMatchObject({code:'ROOM_SNAPSHOT_SEALED'});
        const run=()=>api.readBranch({...current,operationId:randomUUID()});
        await vi.waitFor(async()=>expect((await run()).invocations.at(-1)?.status).toBe('completed'),{timeout:15000});
        const branch=await run(),[first,next]=branch.invocations;
        expect(first).toMatchObject({roomId,invocationId:opened.workflow!.invocationId,publishedSnapshotId:accepted.snapshotId});
        expect(next?.pinnedSnapshotIds).toContain(accepted.snapshotId);
        expect((await api.listRuns({...scope(),status:'completed',rootsOnly:true})).runs).toMatchObject([
            {runId:roomId,stageCount:2,completedStages:2,status:'completed'},
        ]);
        const review=await api.readSnapshot({...current,snapshotId:accepted.snapshotId!});
        expect(review.entries.some(entry=>entry.body.startsWith(evidence))).toBe(true);
        expect(JSON.stringify(review)).not.toContain(prompt);
        expect(JSON.stringify(model.fetch.mock.calls.at(-1)?.[1])).not.toContain(prompt);
        const newRoomId=randomUUID(),newBranchId=randomUUID(),fork={...scope(),kind:'forkDiscussion' as const,
            runId:roomId,branchId:roomId,snapshotId:accepted.snapshotId!,newBranchId,newRoomId};
        await api.change(fork);
        api=await restart();
        expect(await api.change(fork)).toMatchObject({runId:roomId,branchId:newBranchId});
        const copy=await roomApi().readRoom!({...scope(),roomId:newRoomId});
        expect(copy.workflow).toMatchObject({runId:roomId,branchId:newBranchId,lifecycleMode:'interactive',stageCount:1,budget:branch.budget});
        expect(copy.messages.some(message=>message.text===prompt)).toBe(true);
        expect((await run()).invocations[0]?.publishedSnapshotId).toBe(accepted.snapshotId);
        expect((await roomApi().listRooms!(projectId)).map(room=>room.id)).not.toContain(roomId);
    });
},40000);

it('rearms a committed command after a crash before the Kernel received its wake',async()=>{
    await withHost({},async({runtime,projectId,restart})=>{
        const api=runtime.roomWorkflows!,{start,read,scope}=await prepared(api,projectId,one);
        const {WorkflowExecution}=await import('../../../backend/app-core/src/rooms/workflow-execution');
        const arm=vi.spyOn(WorkflowExecution.prototype,'arm').mockRejectedValueOnce(new Error('KERNEL_OFFLINE'));
        try {
            await expect(api.change(start)).rejects.toThrow('WORKFLOW_START_RECONCILE_REQUIRED');
            expect((await read()).invocations[0]?.status).toBe('queued');
        } finally {arm.mockRestore();}
        const next=await restart();
        await vi.waitFor(async()=>{
            expect((await next.readBranch(scope())).invocations[0]?.status).toBe('completed');
        },{timeout:20000,interval:250});
        await next.change(start);
        expect((await next.readBranch(scope())).invocations).toHaveLength(1);
    });
},30000);

async function prepareHandoffBoard(runtime:Awaited<ReturnType<typeof createApplicationRuntime>>){
    const boardId='work',actor={kind:'human' as const,id:'admin'},client=runtime.kanban!;
    await client.create({id:boardId,title:'Work',scope:{kind:'system'},members:[{...actor,roles:['worker','coordinator','reviewer'],responsibility:'Review'}],
        policy:{requireEstimate:false,review:'assignee'}});
    return {boardId,actor,client};
}

it('freezes a real workflow checkpoint into one manual Kanban draft across host restarts',async()=>{
    await withHost({decision:true},async({runtime,projectId,restart,host})=>{
        const {boardId}=await prepareHandoffBoard(runtime);
        const api=runtime.roomWorkflows!,scope={projectId,runId:randomUUID(),branchId:randomUUID()};
        const request={projectId,operationId:randomUUID(),plan,evidenceEntryIds:[]};
        const {confirmDigest}=await api.preview(request);
        await api.change({...request,...scope,kind:'start',confirmDigest});
        const row=await vi.waitFor(async()=>{
            const {invocations}=await api.readBranch({...scope,operationId:randomUUID()});
            const row=invocations.find(i=>i.status==='waiting_approval');
            expect(row?.reviewSnapshotId).toBeTruthy();
            return row!;
        },{timeout:18000,interval:200});
        const input={...scope,boardId,confirmDigest,operationId:randomUUID(),invocationId:row.invocationId,snapshotId:row.reviewSnapshotId!};
        const p=await runtime.sessionHandoffs!.previewSwarmHandoff(input);
        await restart();
        const link=await host().sessionHandoffs!.confirmSwarmHandoff(input,p);
        expect(await host().sessionHandoffs!.confirmSwarmHandoff(input,p)).toEqual(link);
        const record=await host().kanban!.record(boardId,link.id);
        expect(record).toMatchObject({manualStart:true,status:'draft',deliveryMode:'source'});
        expect(record.content).toContain('Reviewed evidence');
        expect(record.externalRefs?.[0]?.revision).toContain(input.snapshotId);
    });
},35000);

async function prepareSwarmChild(runtime:Awaited<ReturnType<typeof createApplicationRuntime>>){
    const {boardId,client,actor}=await prepareHandoffBoard(runtime);
    const command=async(command:Parameters<typeof client.execute>[1]['command'])=>client.execute(boardId,
        {command,expectedRevision:(await client.read(boardId)).revision,operationId:randomUUID()});
    await command({type:'create-item',item:{id:'manager',title:'Manage',responsibility:'Coordinate',acceptance:'All children accepted'}});
    await command({type:'publish-plan',plan:{schema:'kanban.plan/1',rootItemId:'manager',id:'p',revision:1,sealed:true,items:[
        {id:'child',title:'Study',responsibility:'Audit',acceptance:'Evidence',assignee:actor,dependsOn:[],outputs:['result']},
        {id:'next',title:'Implement',responsibility:'Code',acceptance:'Tests',assignee:actor,dependsOn:['child'],
            inputs:{evidence:{fromItemId:'child',output:'result'}}}]}});
    const scope={boardId,itemId:'child'},port=runtime.sessionHandoffs!;
    for(const purpose of ['planning','review'] as const){
        const alternative=await port.previewSwarmTask({...scope,purpose,operationId:randomUUID(),source:{kind:'template',id:'news-event',settings}});
        expect(alternative.input).toContain(purpose);
    }
    const preview=await port.previewSwarmTask({...scope,purpose:'research',operationId:randomUUID(),source:{kind:'template',id:'news-event',settings}});
    await expect(port.bindSwarmTask(scope,preview.requestId,'changed')).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
    await port.bindSwarmTask(scope,preview.requestId,preview.digest);
    expect(await port.swarmTask(scope)).toMatchObject({status:'pending',group:settings.title});
    await command({type:'prepare-dispatch',itemId:'child',dispatchId:'original'});
    const {executor,cancel}=await workflowExecutor(runtime,boardId);
    const dispatch=(await client.workflow(boardId)).dispatches.original!;
    const h=await executor.prepare(dispatch,(await client.item(boardId,'child')).item);
    await executor.start(h);
    return {scope,port,h,dispatch,boardId,cancel};
}

it('resumes a bounded swarm and supplies its sealed evidence to a dependent Kanban child',async()=>{
    await withHost({},async({runtime,host,restart})=>{
        const {scope,port,h,dispatch,boardId}=await prepareSwarmChild(runtime);
        await vi.waitFor(async()=>expect((await port.swarmTask(scope)).status).toBe('completed'),{timeout:15000,interval:200});
        const before=await port.swarmTask(scope);
        await restart();
        const reopened=await workflowExecutor(host(),boardId),client=host().kanban!;
        const receipt=await reopened.executor.inspect(structuredClone(h));
        expect(receipt.outcome).toBe('succeeded');
        expect(await reopened.journal.verify(receipt.outputs!,dispatch.id)).toBe(true);
        expect((await host().sessionHandoffs!.swarmTask(scope)).runId).toBe(before.runId);
        const command=async(command:Parameters<typeof client.execute>[1]['command'])=>client.execute(boardId,
            {command,expectedRevision:(await client.read(boardId)).revision,operationId:randomUUID()});
        await command({type:'observe-execution',dispatchId:dispatch.id,fence:dispatch.fence,...receipt});
        expect((await client.workflow(boardId)).dispatches.original?.outcome).toBe('accepted');
        await command({type:'prepare-dispatch',itemId:'next',dispatchId:'implementation'});
        expect((await client.workflow(boardId)).dispatches.implementation!.inputs.evidence).toEqual(receipt.outputs![0]);
    });
},30000);

it('waits for a real swarm stop receipt when Kanban cancels',async()=>{
    await withHost({beforeResponse:async()=>{await new Promise(resolve=>setTimeout(resolve,300));}},async({runtime})=>{
        const {scope,port,cancel,dispatch}=await prepareSwarmChild(runtime);
        await vi.waitFor(async()=>expect(await cancel(dispatch.id)).toBe('cancelled'),{timeout:12000,interval:150});
        expect((await port.swarmTask(scope)).status).toBe('canceled');
    });
},20000);
