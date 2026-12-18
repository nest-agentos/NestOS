import type {KanbanBoardHeader,KanbanClient,KanbanCommand,KanbanPrincipal} from '@nestos/kanban/contracts';
import {kanbanReference,isKanbanRecurringRunBoard} from '@nestos/kanban/contracts';
import type {BoardScope,HandoffPort,HandoffProposal,HandoffSource,HandoffResponse,HandoffSelection,HandoffLink,HandoffStatus,
    RoomWorkflowOperatorPort,ProjectService} from '@nestos/app-contracts/services';
import type {SuperadminBlackboardDataset} from '@nestos/app-contracts/superadmin';
import type {ISessionRepository} from '@nestos/llm-session';
import {createModuleLogger} from '@nestos/common';
import type {handoffStore} from '../session/blackboard';
import {KanbanError} from '@nestos/kanban';
import {requireValue} from './validation';
import {proposalDigest,ProposalConfirmationService} from './proposal-confirmation';
import {REMOTE_PROJECT_REFERENCE,PRIMARY_PROJECT_REFERENCE} from './resource-catalog';

export interface HandoffHost {
    journal:import("@nestos/kanban/integration").KanbanAutomationJournal;
    client:KanbanClient;repository:ISessionRepository;store:ReturnType<typeof handoffStore>;actor:string;projects:ProjectService;
    workflows?:RoomWorkflowOperatorPort;
    templates(projectId:string):Promise<Array<{id:string;title:string}>>;
    writable(sessionId:string):Promise<void>;
    authorize(sessionId:string,toolId:string):Promise<void>;
    authorizeWorkflow(projectId:string):Promise<void>;
}
const log=createModuleLogger('kanban.handoff');
const gate=new ProposalConfirmationService();
const propose='kanban_propose_handoff';

function writable(board:KanbanBoardHeader,actor:KanbanPrincipal){
    return actor.kind==='human'&&!board.lifecycle&&!board.deletedAt&&board.scope.kind!=='project'&&!isKanbanRecurringRunBoard(board)
        &&board.members?.some(m=>m.kind===actor.kind&&m.id===actor.id&&m.roles?.includes('coordinator'));
}
async function targets(client:KanbanClient) {
    const [actor,boards]=await Promise.all([client.currentPrincipal(),client.boardHeaders?.()??client.catalog()]);
    return boards.filter(board=>writable(board,actor));
}

export async function target(client:KanbanClient,id?:string,remote?:boolean) {
    const board=id?(await client.boardHeader?.(id)??(await client.catalog(id)).find(b=>b.id===id)):(await targets(client))[0];
    requireValue(board&&writable(board,await client.currentPrincipal()),'HANDOFF_BOARD_UNAUTHORIZED');
    const startBlocker=remote===false?'project' as const:remote&&(!client.runRecord||!board.automation?.enabled)?'automation' as const:undefined;
    return {boardId:board.id,boardTitle:board.title,boardNumber:board.number,boardRevision:board.revision,...(startBlocker?{startBlocker}:{})};
}

function material(ds:SuperadminBlackboardDataset,input:HandoffSelection){
    if(ds.view==='document'){
        requireValue(!input.itemIds?.length,'HANDOFF_SELECTION_INVALID');
        const body=ds.markdown??'',indices=input.selectedTaskIndices??[];
        if(!indices.length)return {content:body,selected:[]};
        const tasks=body.split(/\r?\n/).filter(line=>/^\s*[-*+]\s+\[[ xX]\]\s+.+$/.test(line));
        requireValue(indices.length<=100&&new Set(indices).size===indices.length&&indices.every(i=>Number.isInteger(i)&&tasks[i]),'HANDOFF_SELECTION_INVALID');
        return {content:indices.map(i=>tasks[i]).join('\n'),selected:indices.map(String)};
    }
    const selected=input.itemIds??[];
    requireValue(!input.selectedTaskIndices?.length&&selected.length&&new Set(selected).size===selected.length,'HANDOFF_SELECTION_INVALID');
    const rows=selected.map(id=>{
        const row=ds.items.find(r=>r.id===id);
        requireValue(row,'HANDOFF_SELECTION_INVALID');
        return JSON.stringify({id,title:row.title,source:row.source,subtitle:row.subtitle,content:row.content,ref:row.ref});
    });
    return {content:rows.join('\n'),selected};
}

export function validateMaterial(title:string,body:string,acceptance:string){
    for(const [value,max] of [[title,160],[body,8000],[acceptance,2000]] as const)
        requireValue(typeof value==='string'&&value.trim()&&value.length<=max,'HANDOFF_SCOPE_INVALID');
}

async function session(host:HandoffHost,scope:BoardScope,id:string) {
    await host.authorize(scope.sessionId,id);
    const manifest=await host.repository.getManifest(scope.sessionId);
    requireValue(manifest.currentBranch===scope.branch&&manifest.archivedAt===undefined&&!manifest.parentSessionId,'HANDOFF_SESSION_UNAVAILABLE');
    const folder=manifest.folder?await host.projects.forFolder(manifest.folder):await host.projects.personal();
    requireValue(folder,'HANDOFF_PROJECT_UNAVAILABLE');
    const projectId=folder.project.id;
    const mount=host.projects.remoteMounts?.list(projectId).find(row=>row.at==='/');
    if(id===propose)requireValue(mount?.access!=='ro'&&(folder.project.source?.kind!=='remote'||mount?.access==='rw'),'HANDOFF_PROJECT_READ_ONLY');
    const state=await host.store.read(scope.sessionId,scope.branch);
    requireValue(state,'HANDOFF_BOARD_REQUIRED');
    return {state,projectId,remote:folder.project.source?.kind==='remote'};
}

async function suggestion(host:HandoffHost,projectId:string,input:HandoffSelection){
    if(input.suggestedExecution?.kind!=='swarm-playbook')return;
    const selected=(await host.templates(projectId)).find(p=>p.id===input.suggestedExecution?.playbookId);
    requireValue(selected,'SWARM_TEMPLATE_INVALID');
    return selected;
}

async function prepare(host:HandoffHost,input:HandoffSelection,origin:'human'|'agent'){
    const {state,projectId,remote}=await session(host,input,propose);
    if(origin==='agent')await host.authorize(input.sessionId,'session_blackboard_read');
    const requestId=proposalDigest([host.actor,input.sessionId,input.branch,origin,input.operationId]);
    requireValue(!state.linked?.some(link=>link.requestId===requestId),'HANDOFF_ALREADY_LINKED');
    if(state.handoff?.requestId===requestId)return state.handoff;
    const replace=origin==='human'&&input.replacesDigest&&state.handoff?.digest===input.replacesDigest;
    requireValue(!state.committing&&(!state.handoff||replace||state.handoff.expiresAt<=Date.now()),'HANDOFF_PENDING');
    requireValue(input.revision===state.revision&&!!input.operationId,'HANDOFF_CHANGED');
    const ds=state.datasets.find(d=>d.id===input.datasetId);
    requireValue(ds?.toolId==='session_blackboard_publish','HANDOFF_TAB_MISSING');
    const {content,selected}=material(ds,input);
    const title=input.title??ds.title,acceptance=input.acceptance??title;
    validateMaterial(title,content,acceptance);
    const source:HandoffSource={system:'nestos-session-blackboard',id:input.sessionId,branch:input.branch,
        projectId,snapshotId:ds.id,selected,revision:state.revision,sha256:proposalDigest(content)};
    requireValue(JSON.stringify(source).length<=8000,'HANDOFF_SCOPE_INVALID');
    const targetKind=input.targetKind??'decision';
    requireValue(['decision','task'].includes(targetKind),'HANDOFF_KIND_INVALID');
    const deliveryMode=targetKind==='decision'?input.deliveryMode??'source':undefined;
    requireValue(!deliveryMode||['source','build','release'].includes(deliveryMode),'HANDOFF_MODE_INVALID');
    const [board,suggestedPlaybook]=await Promise.all([target(host.client,input.boardId,targetKind==='decision'?remote:undefined),suggestion(host,projectId,input)]);
    const proposal=gate.freeze({...board,suggestedPlaybook,origin,projectId,source,deliveryMode,title,content,acceptance,targetKind},host.actor,requestId);
    await host.writable(input.sessionId);
    await host.store.save(state,proposal);
    return proposal;
}

export function linkFor(p:HandoffProposal):HandoffLink{
    return {sourceDigest:proposalDigest(p.source),requestId:p.requestId,id:'handoff-'+p.requestId,boardId:p.boardId,boardNumber:p.boardNumber,targetKind:p.targetKind,digest:p.digest};
}

async function command(host:HandoffHost,p:HandoffProposal):Promise<KanbanCommand>{
    const {id}=linkFor(p),{title,content,acceptance,source}=p;
    const externalRefs:import('@nestos/kanban/contracts').KanbanExternalReference[]=[{system:source.system,id:source.id,revision:JSON.stringify(source)},
        {system:'nestos-handoff',id:p.requestId,revision:p.digest}];
    if(p.suggestedPlaybook)externalRefs.push({system:'nestos-swarm-suggestion',id:p.suggestedPlaybook.id});
    const project=await host.projects.get(p.projectId);
    if(project.project.source?.kind==='remote'){
        requireValue(host.projects.remoteMounts?.list(p.projectId).some(m=>m.at==='/'&&m.access==='rw'),'HANDOFF_PROJECT_READ_ONLY');
        for(const system of [REMOTE_PROJECT_REFERENCE,PRIMARY_PROJECT_REFERENCE])externalRefs.push({system,id:p.projectId});
    }
    if(p.targetKind==='task')return {type:'create-item',stage:'backlog',launch:{mode:'manual'},item:{
        id,title,responsibility:content,acceptance,externalRefs,taskType:'coordination',eligiblePrincipals:[await host.client.currentPrincipal()]}};
    return {type:'append-record',record:{id,kind:'decision',title,content,rationale:acceptance,deliveryMode:p.deliveryMode,verificationLevel:p.deliveryMode==='release'?'full':'none',manualStart:true,externalRefs,itemIds:[],sources:[]}};
}

async function trace<T>(stage:string,operationId:string,work:()=>Promise<T>):Promise<T>{
    const started=Date.now();
    try{
        const result=await work();
        log.info('kanban.handoff',{operationId,stage,result:'success',durationMs:Date.now()-started});
        return result;
    }catch(error){
        const raw=(error as {code?:string}).code;
        const code=raw&&/^[A-Z][A-Z0-9_]{0,64}$/.test(raw)?raw:'HANDOFF_FAILED';
        log.warn('kanban.handoff',{operationId,stage,result:'failure',code,durationMs:Date.now()-started});
        throw error;
    }
}

export async function commit(host:HandoffHost,p:HandoffProposal){
    const operationId='handoff-'+p.requestId;
    return trace('commit',operationId,async()=>{
        const request={operationId,expectedRevision:p.boardRevision,command:await command(host,p)};
        if(host.client.executeReceipt)await host.client.executeReceipt(p.boardId,request);
        else await host.client.execute(p.boardId,request);
        return linkFor(p);
    });
}

async function respond(host:HandoffHost,input:HandoffResponse){
    const {state,projectId,remote}=await session(host,input,propose);
    const done=state.linked?.find(l=>l.requestId===input.requestId&&l.digest===input.digest);
    if(done){
        requireValue((done.intent??'confirm')===input.action,'HANDOFF_CHANGED');
        if(done.failureCode)throw new KanbanError(done.failureCode);
        return done;
    }
    const p=state.handoff;
    requireValue(p&&p.requestId===input.requestId&&p.actor===host.actor&&p.digest===input.digest,'HANDOFF_CHANGED');
    await host.writable(input.sessionId);
    if(input.action==='dismiss'){
        requireValue(!state.committing,'HANDOFF_COMMITTING');
        await host.store.save(state);
        return;
    }
    const intent=input.action==='confirm'?undefined:input.action;
    requireValue(projectId===p.projectId&&(input.action==='confirm'||p.targetKind==='decision'&&(intent==='record'||intent==='start')),'HANDOFF_UNAUTHORIZED');
    if(intent==='start')requireValue(!p.startBlocker&&remote,'HANDOFF_START_UNAVAILABLE');
    const marker=intent?p.requestId+'-'+intent:p.requestId;
    const board=await target(host.client,p.boardId);
    if(state.committing)requireValue(state.committing===marker,'HANDOFF_CHANGED');
    if(!state.committing){
        gate.check(p,host.actor,input.digest);
        requireValue(state.revision===p.source.revision+1&&board.boardRevision===p.boardRevision,'HANDOFF_CHANGED');
        await host.store.save(state,p,undefined,marker);
    }
    return finish(host,p,marker,intent);
}

async function advance(host:HandoffHost,p:HandoffProposal,link:HandoffLink){
    const {client}=host,{boardId,id,intent}=link;
    const [record,board]=await Promise.all([client.record(boardId,id),target(client,boardId)]);
    requireValue(record.externalRefs?.some(ref=>ref.system==='nestos-handoff'&&ref.revision===p.digest),'HANDOFF_CHANGED');
    if(record.status==='draft'){
        requireValue(record.revision===1,'HANDOFF_CHANGED');
        await trace('review',id,()=>client.execute(boardId,{operationId:id+'-review',expectedRevision:board.boardRevision,
            command:{type:'review-record',recordId:id,accept:true}}));
    }else requireValue(record.status==='confirmed'&&record.revision===2,'HANDOFF_CHANGED');
    if(intent==='start'){
        requireValue(client.runRecord,'HANDOFF_RUN_UNAVAILABLE');
        await trace('start',id,()=>client.runRecord!(boardId,{operationId:id+'-start',recordId:id,expectedRevision:2,placement:'current-board'}));
    }
}

async function finish(host:HandoffHost,p:HandoffProposal,marker:string,intent:HandoffLink['intent']) {
    const {id,branch}=p.source;
    const link:HandoffLink={...linkFor(p),...(intent?{intent}:{})};
    try{
        await commit(host,p);
    }catch(error){
        const row=await status(host.client,link);
        if(row.status==='unavailable'){
            const state=await host.store.read(id,branch);
            if(state?.committing===marker&&error instanceof KanbanError)await host.store.save(state,p);
            throw error;
        }
    }
    try{
        if(intent)await advance(host,p,link);
    }catch(error){
        const code=(error as {code?:string}).code;
        link.failureCode=code&&/^[A-Z][A-Z0-9_]{0,64}$/.test(code)?code:'HANDOFF_ADVANCE_FAILED';
        throw error;
    }finally{
        const state=await host.store.read(id,branch);
        if(state?.committing===marker)await host.store.save(state,undefined,link);
    }
    return link;
}

export async function status(client:KanbanClient,link:HandoffLink):Promise<HandoffStatus>{
    try{
        const row=link.targetKind==='task'?(await client.item(link.boardId,link.id)).item:await client.record(link.boardId,link.id);
        requireValue(row.externalRefs?.some(ref=>ref.system==='nestos-handoff'&&ref.revision===link.digest),'HANDOFF_CHANGED');
        const reference=kanbanReference({id:link.boardId,number:link.boardNumber},row);
        const blocked='blocked' in row?row.blocked?.reason:undefined;
        const page=row.status==='confirmed'?await client.recordExecutionPage?.(link.boardId,link.id,{limit:1,includeManagementTasks:false}):undefined;
        const execution=page?.active[0]??page?.items[0];
        return {...link,title:row.title,number:row.number,reference,status:execution?.state??row.status,blocked:execution?.code??blocked?.slice(0,180)};
    }catch{return {...link,status:'unavailable'};}
}

async function linkedBlackboard(host:HandoffHost,boardId:string,itemId:string){
    const {item}=await host.client.item(boardId,itemId);
    const ref=item.externalRefs?.find(r=>r.system==='nestos-session-blackboard');
    requireValue(ref?.revision,'HANDOFF_SOURCE_MISSING');
    const source=JSON.parse(ref.revision) as HandoffSource;
    const {state}=await session(host,{sessionId:ref.id,branch:source.branch},'session_blackboard_list');
    const link=state.linked?.find(l=>l.id===itemId&&l.boardId===boardId&&l.sourceDigest===proposalDigest(source));
    requireValue(link&&item.externalRefs?.some(r=>r.system==='nestos-handoff'&&r.revision===link.digest),'HANDOFF_SOURCE_MISSING');
    const tab=state.datasets.find(d=>d.id===source.snapshotId);
    requireValue(tab,'HANDOFF_TAB_MISSING');
    return {revision:state.revision,title:tab.title,review:tab.review??'proposed' as const};
}

export function sessionGate(host:HandoffHost):Pick<HandoffPort,'handoffTargets'|'linkedBlackboard'|'linkedStatus'|'proposeHandoff'|'respondHandoff'> & {
    suggest(input:HandoffSelection):Promise<HandoffProposal>;
    templates(id:string):Promise<Array<{id:string;title:string}>>;
} {
    return {
        linkedBlackboard:(board,item)=>linkedBlackboard(host,board,item),
        handoffTargets:async()=> (await targets(host.client)).map(({id,title})=>({id,title})),
        templates:async id=>{
            const manifest=await host.repository.getManifest(id);
            const project=manifest.folder?await host.projects.forFolder(manifest.folder):await host.projects.personal();
            return project?host.templates(project.project.id):[];
        },
        suggest:input=>trace('suggest',proposalDigest(input.operationId),()=>prepare(host,input,'agent')),
        proposeHandoff:input=>trace('preview',proposalDigest(input.operationId),()=>prepare(host,input,'human')),
        respondHandoff:input=>trace('respond',proposalDigest(input.requestId),()=>respond(host,input)),
        linkedStatus:async scope=>{
            const {state}=await session(host,scope,'kanban_read_linked_status');
            return Promise.all((state.linked??[]).slice(0,12).map(link=>status(host.client,link)));
        },
    };
}
