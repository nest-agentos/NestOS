import {randomUUID,t} from '@nestos/common';
import type {RoomWorkflowOperatorPort,RoomTarget,WorkflowBenchmark,RoomWorkflowConfirmation,WorkflowSessionRef} from '@nestos/app-contracts/services';
import {chainButton,chainElement,label} from './chain-plan';
import {SessionEvidencePicker} from './workflow-session';
import {submitWorkflowStart} from './workflow-start';

type Act=(work:()=>Promise<unknown>)=>Promise<void>;
export async function benchmarkForm(api:RoomWorkflowOperatorPort,targets:()=>Promise<RoomTarget[]>,source:WorkflowSessionRef|undefined,act:Act,open:(id:string,branch:string)=>Promise<void>) {
    const form=chainElement('section'),scenario=chainElement('select'),connection=chainElement('select'),review=chainElement('div');
    const picker=source?new SessionEvidencePicker(api,source,act):undefined;
    const [catalog]=await Promise.all([targets(),picker?.load()]);
    for (const name of ['proposal','revision','scatter','steering'] as const) scenario.append(new Option(t(`room.benchmark.${name}`),name));
    for (const item of catalog.filter(r=>r.kind==='connection')) connection.append(new Option(item.name,item.id,!!item.isDefault,!!item.isDefault));
    let generation=0;
    function invalidate() {generation++;review.replaceChildren();}
    form.addEventListener('change',invalidate);
    const preview=chainButton(t('room.chain.preview'),()=>void act(async()=>{
        invalidate();
        const current=generation;
        const request={projectId:'root',evidenceEntryIds:[],benchmark:{scenario:scenario.value as WorkflowBenchmark['scenario'],connectionId:connection.value},
            ...(picker?{sessionSource:{...picker.source,keys:[...picker.selected.keys()]}}:{})};
        const result=await api.preview({...request,operationId:randomUUID()});
        if (generation!==current) return;
        let id=randomUUID(),op=randomUUID();
        const start=chainButton(t('room.chain.confirm'),()=>void act(async()=>{
            start.disabled=true;
            try {
                const receipt=await submitWorkflowStart(api,{...request,kind:'start',runId:id,branchId:id,operationId:op,confirmDigest:result.confirmDigest});
                id=receipt.runId;op=receipt.operationId;
                await open(receipt.runId,receipt.branchId);
            }
            finally {start.disabled=false;}
        }));
        review.replaceChildren(roster(result),start);
    }));
    preview.disabled=!connection.options.length;
    form.append(chainElement('p',t('room.benchmark.help')),label(t('room.benchmark.scenario'),scenario),
        label(t('room.benchmark.connection'),connection),...(picker?[picker.element]:[]),preview,review);
    return form;
}
function roster({resolvedPlan:plan}:RoomWorkflowConfirmation) {
    const list=chainElement('section');
    list.append(chainElement('h3',plan.title),chainElement('p',t('room.workflow.limits',{tokens:plan.policy.rootTokenBudget,
        hours:plan.policy.wallClockTimeoutMs/3600000,minutes:plan.policy.approvalTimeoutMs/60000})));
    for (const node of plan.nodes) {
        list.append(chainElement('h4',node.nodeId));
        if(node.checkpointBeforeStart) list.append(chainElement('p',t('room.benchmark.checkpoint')));
        if(node.executor.nodeKind==='swarm_room') list.append(chainElement('code',node.executor.allowedTools?.join(', ') ?? ''));
        if(node.executor.nodeKind==='swarm_room') for(const m of node.executor.settings.members)
            list.append(chainElement('p',[m.displayName,m.role,m.modelId,m.instructions].filter(Boolean).join(' · ')));
    }
    return list;
}
