import {randomUUID,t} from '@nestos/common';
import type {RoomView,RoomWorkflowCommand,RoomWorkflowConfirmation,RoomWorkflowOperatorPort,WorkflowPlaybook} from '@nestos/app-contracts/services';
import {chainButton,chainElement,RoomChainPlanForm,type SwarmButtonVariant} from './chain-plan';
import type {RoomBackend} from './page';

export interface DiscussionNavigation {
    openRun(run:string,branch:string):Promise<void>;
    openRoom(room:string):Promise<void>;
    openAdvanced():Promise<void>;
}

export class DiscussionControls {
    readonly element=chainElement('section');
    private readonly toolbar=chainElement('div');
    private readonly panel=chainElement('div');
    private readonly status=chainElement('p');
    private busy=false;
    private pending?:{key:string;command:Extract<RoomWorkflowCommand,{kind:'appendStage'}>};
    constructor(private api:RoomWorkflowOperatorPort,private backend:RoomBackend,private projectId:string,
        private navigation:DiscussionNavigation,private refresh:()=>void) {
        this.element.className='room-discussion-controls';
        this.status.setAttribute('role','status');
        this.element.append(this.toolbar,this.status,this.panel);
    }

    hasPendingInput(): boolean {return this.busy || !!this.pending || this.panel.childElementCount > 0;}

    update(room:RoomView) {
        const link=room.workflow;
        this.element.hidden=link?.lifecycleMode==='bounded_stage';
        const budget=link?.budget ?? {limit:room.settings.tokenBudget,spent:room.usedTokens,reserved:0};
        const usage=chainElement('span',t('room.workflow.discussionBudget',{spent:budget.spent,limit:budget.limit}));
        usage.className='swarm-budget-pill';
        usage.title=t('room.workflow.usage',budget);
        this.toolbar.replaceChildren(usage);
        if (link?.lifecycleMode==='interactive' && link.status==='paused_auth') this.toolbar.append(this.button('room.workflow.resumeAuth',async()=>{
            await this.backend.changeRoom({projectId:this.projectId,roomId:room.id,operationId:randomUUID(),kind:'continue'});
            this.refresh();
        },'warning'));
        if (this.element.hidden) return;
        if (room.archivedAt) return;
        if (link?.snapshotId) this.toolbar.append(this.button('room.workflow.forkDiscussion',()=>this.fork(room),'secondary'));
        if (link && link.stageCount>1) return;
        this.toolbar.append(this.button('room.workflow.append',()=>this.edit(room),'secondary'));
        if (!link?.snapshotId && (room.artifacts.length || room.structuredBoard?.length))
            this.toolbar.append(this.button('room.workflow.seal',()=>this.preview(room,[]),'ghost'));
    }
    private button(key:Parameters<typeof t>[0],work:()=>Promise<unknown>,variant:SwarmButtonVariant='secondary') {
        return chainButton(t(key),()=>void this.action(work),variant);
    }
    private async action(work:()=>Promise<unknown>) {
        if (this.busy) return;
        this.busy=true;this.status.textContent='';
        try {await work();}
        catch(error) {
            const failure=error as {details?:{workflowCode?:string};code?:string;message?:string};
            const code=failure.details?.workflowCode ?? failure.code ?? failure.message ?? 'ROOM_FAILED';
            const key=`room.error.${code}`;
            const message=t(key as Parameters<typeof t>[0]);
            this.status.textContent=message===key?t('room.chain.error',{code}):message;
        } finally {this.busy=false;}
    }
    private scope(room:RoomView) {
        return {projectId:this.projectId,roomId:room.id,runId:room.workflow?.runId ?? room.id,
            branchId:room.workflow?.branchId ?? room.id,operationId:randomUUID()};
    }
    private async edit(room:RoomView) {
        const form=await RoomChainPlanForm.open(this.backend,this.projectId,plan=>void this.action(()=>this.preview(room,plan.stages)),false,'append');
        this.panel.className='swarm-discussion-drawer';
        this.panel.replaceChildren(form.element,this.button('room.workflow.closeReview',async()=>{this.panel.replaceChildren();},'ghost'));
    }
    private async preview(room:RoomView,stages:WorkflowPlaybook['stages']) {
        const request={...this.scope(room),revision:room.revision,stages};
        const preview=await this.api.previewAppend(request);
        const button=this.button(stages.length?'room.workflow.confirmAppend':'room.workflow.confirmSeal',()=>this.accept(request,preview),'primary');
        const actions=chainElement('div'); actions.className='swarm-form-footer';
        actions.append(this.button('room.workflow.closeReview',async()=>this.panel.replaceChildren(),'ghost'),button);
        this.panel.className='swarm-discussion-drawer';
        this.panel.replaceChildren(appendReview(preview),actions);
    }
    private async accept(request:Parameters<RoomWorkflowOperatorPort['previewAppend']>[0],preview:RoomWorkflowConfirmation) {
        const key=JSON.stringify([request,preview.confirmDigest]);
        if (this.pending?.key!==key) this.pending={key,command:{...request,kind:'appendStage',confirmDigest:preview.confirmDigest}};
        const receipt=await this.api.change(this.pending.command);
        if (!receipt.snapshotId) throw Error('ROOM_SNAPSHOT_RECEIPT_MISSING');
        this.pending=undefined;this.panel.replaceChildren();
        if (request.stages.length) await this.navigation.openRun(receipt.runId,receipt.branchId);
        else this.refresh();
    }
    private async fork(room:RoomView) {
        const scope=this.scope(room),snapshotId=room.workflow?.snapshotId;
        if (!snapshotId) return;
        const key=JSON.stringify([scope.runId,scope.branchId,snapshotId]);
        if (this.forkRequest?.key!==key) this.forkRequest={key,command:{...scope,kind:'forkDiscussion',snapshotId,newRoomId:randomUUID(),newBranchId:randomUUID()}};
        await this.api.change(this.forkRequest.command);
        await this.navigation.openRoom(this.forkRequest.command.newRoomId);
    }
    private forkRequest?:{key:string;command:Extract<RoomWorkflowCommand,{kind:'forkDiscussion'}>};
}

function appendReview(preview:RoomWorkflowConfirmation) {
    const box=chainElement('section'),line=chainElement('p',t('room.workflow.appendBudget',{limit:preview.resolvedPlan.policy.rootTokenBudget}));
    const stages=chainElement('ol');
    for (const stage of preview.resolvedPlan.nodes.slice(1)) {
        if (stage.executor.nodeKind!=='swarm_room') continue;
        const li=chainElement('li',stage.executor.settings.title),members=chainElement('ul');
        for (const member of stage.executor.settings.members)
            members.append(chainElement('li',[member.displayName ?? member.alias,member.role==='moderator'?t('room.chain.moderator'):t('room.chain.participant'),
                member.target.id,member.modelId,member.instructions].filter(Boolean).join(' · ')));
        li.append(members);stages.append(li);
    }
    box.append(line,stages);
    return box;
}
