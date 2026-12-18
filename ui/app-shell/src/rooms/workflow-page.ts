import {randomUUID,t} from '@nestos/common';
import {createSwarmBudgetMeter,createSwarmStageGraph,createSwarmStatusBadge,type SwarmPipelineStep} from '@nestos/workbench-ui';
import type {BlackboardEntry,HumanBoardEdit,NodeInvocation,PendingPlanRevision,RoomTarget,RoomWorkflowCommand,
    RoomWorkflowOperatorPort,WorkflowSnapshotReview,RoomView,RunnableNode} from '@nestos/app-contracts/services';
import {addMember,chainButton,chainElement,editMember,label,type SwarmButtonVariant} from './chain-plan';
import {computeStageStates,displayStatusTone,type StageState} from './workflow-stages';
import type {RoomPage} from './page';
import {roomOperation} from './operations';

type View=Awaited<ReturnType<RoomWorkflowOperatorPort['readBranch']>>;
type Command=RoomWorkflowCommand extends infer C ? C extends RoomWorkflowCommand ? Omit<C,'operationId'|'runId'|'branchId'|'projectId'>:never:never;
type Action=(work:()=>Promise<unknown>)=>Promise<void>;
export type RenderRoom=(id:string,readOnly:boolean)=>RoomPage|Promise<RoomPage>;

const statusTone = displayStatusTone;

function appendPartialWarning(host: HTMLElement, stages: readonly StageState[]) {
    const count = stages.filter(stage => stage.displayStatus === 'partial_completed').length;
    if (count) host.append(createSwarmStatusBadge(t('room.workflow.partialStages', {count}), 'warning'));
}

function indexView(view:View) {
    const nodesById=new Map(view.plan.nodes.map(node=>[node.nodeId,node]));
    const snapshotsByInvocation=new Map<string,string[]>();
    const inputs=new Set<string>();
    for (const {producer,snapshotId} of view.snapshots) {
        const ids=snapshotsByInvocation.get(producer.invocationId) ?? [];
        ids.push(snapshotId);
        snapshotsByInvocation.set(producer.invocationId,ids);
        if (producer.nodeId==='$input') inputs.add(snapshotId);
    }
    return {...view,nodesById,snapshotsByInvocation,inputs};
}
type IndexedView=ReturnType<typeof indexView>;

function interactiveRoom(view:View) {
    const [node]=view.plan.nodes;
    if (view.plan.nodes.length!==1 || node?.lifecycleMode!=='interactive') return;
    let latest:NodeInvocation|undefined;
    for (const row of view.invocations) {
        if (row.nodeId===node.nodeId && !row.scopeTag && (!latest || row.attemptSeq>=latest.attemptSeq)) latest=row;
    }
    return latest?.roomId;
}


export class WorkflowRunPage {
    readonly element=chainElement('section');
    private readonly heading=chainElement('h3');
    private readonly summary=chainElement('div');
    private readonly nodes=chainElement('ol');
    private readonly topology=chainElement('div');
    private readonly detail=chainElement('div');
    private readonly evidence=chainElement('aside');
    private readonly operations=new Map<string,string>();
    private previous?:string;
    private view?:IndexedView;
    private disposed=false;
    private visible=true;
    private selectedNodeId?:string;
    private readonly forks=new Map<string,{operationId:string;newBranchId:string}>();
    private editing=false;
    private room?:{id:string;page:RoomPage;panel:HTMLElement};

    constructor(private readonly api:RoomWorkflowOperatorPort,private readonly projectId:string,private readonly runId:string,
        private readonly branchId:string,private readonly targets:()=>Promise<RoomTarget[]>,private readonly title:(title:string)=>void,
        private readonly action:Action, private readonly schedule:(active:boolean)=>void,private readonly openBranch:(id:string)=>Promise<void>,
        private readonly focusId?:string,private readonly readRoom?:(id:string)=>Promise<RoomView>,
        private readonly openNative?:(profile:string,session:string)=>Promise<void>,private readonly changed?:()=>void,
        private readonly renderRoom?:RenderRoom,private initial?:View,private readonly handoffs?:import('@nestos/app-contracts/superadmin').SessionBlackboardPort) {
        const review=chainElement('div'); review.className='room-workflow-review';
        this.element.className='swarm-run-page';
        this.heading.className='swarm-run-page__title';
        this.summary.className='swarm-run-summary';
        this.topology.className='room-workflow-progress';
        this.nodes.className='swarm-node-list';
        this.detail.className='swarm-detail-panel';
        this.evidence.className='swarm-evidence-drawer';
        this.evidence.hidden=true;
        review.append(this.detail,this.evidence);
        this.element.append(this.heading,this.summary,this.topology,this.nodes,review);
    }
    private scope() {return {projectId:this.projectId,branchId:this.branchId,runId:this.runId,operationId:randomUUID()};}
    private button(key:Parameters<typeof t>[0],work:()=>Promise<unknown>,variant:SwarmButtonVariant='secondary') {
        return chainButton(t(key),()=>void this.action(work),variant);
    }

    async refresh():Promise<boolean> {
        if (this.disposed) return false;
        const scope=this.scope();
        const data=this.initial ?? await roomOperation('room.read','workflow-branch',scope.operationId,()=>this.api.readBranch(scope));
        this.initial=undefined;
        if (this.disposed) return false;
        const roomId=interactiveRoom(data);
        if (roomId) return this.showDiscussion(data.plan.title,roomId);
        if (this.element.classList.contains('room-workflow--compact')) {
            this.element.classList.remove('room-workflow--compact');
            await this.releaseRoom();
            if (this.disposed) return false;
            this.previous=undefined;
        }
        const identity=JSON.stringify([data.confirmDigest,data.invocations,data.budget,data.snapshots,data.branches]);
        const changed=this.previous!==identity;
        if (changed || !this.view) this.view=indexView(data);
        this.previous=identity;
        if (this.focusId) return this.refreshFocus(this.view,changed);
        if (changed) this.renderOverview(this.view);
        const active=!data.invocations.length || data.invocations.some(row=>!['completed','partial_completed','blocked','canceled'].includes(row.status));
        this.schedule(active);
        return active;
    }
    private async showDiscussion(title:string,roomId:string) {
        this.element.classList.add('room-workflow--compact');
        this.summary.replaceChildren();this.nodes.replaceChildren();
        this.title(title);
        await this.discussion(roomId,false);
        this.schedule(false);
        return true;
    }

    private async refreshFocus(view:IndexedView,changed:boolean) {
        const row=view.invocations.find(i=>i.invocationId===this.focusId);
        if (!row) throw Error(t('room.workflow.missingStage'));
        const spec=view.nodesById.get(row.nodeId);
        if (changed) {
            this.title(spec?.executor.nodeKind==='swarm_room'?spec.executor.settings.title:row.nodeId);
            this.nodes.replaceChildren(this.node(view,row,false));
            this.heading.textContent=view.plan.title;
        }
        const loadRoom=changed || row.status==='running' || this.detail.childElementCount===0;
        if (loadRoom && !this.editing && row.roomId && spec?.executor.nodeKind==='swarm_room' && row.status!=='queued')
            await this.discussion(row.roomId);
        this.schedule(row.status==='queued' || row.status==='running' || row.status==='pending');
        return changed;
    }
    private renderOverview(view:IndexedView) {
        this.heading.textContent=view.plan.title;this.title(view.plan.title);
        const {stages,layers}=computeStageStates(view.plan,view.invocations);
        this.renderSummary(view,stages);
        this.renderTopology(view,layers);
        this.renderStageCards(view,stages);
        if (!this.editing) this.detail.replaceChildren();
    }
    private renderTopology(view:IndexedView,layers:StageState[][]) {
        this.topology.replaceChildren();
        if (view.plan.nodes.length<2 || this.focusId) {this.topology.hidden=true;return;}
        this.topology.hidden=false;
        const graphLayers: SwarmPipelineStep[][] = layers.map(layer => layer.map(stage => {
            const latest=stage.latest;
            const name=stage.node.executor.nodeKind==='swarm_room'?stage.node.executor.settings.title:stage.node.nodeId;
            return {
                index: stage.index,
                title: name,
                statusLabel: t(`room.workflow.state.${stage.displayStatus}`),
                tone: statusTone(stage.displayStatus),
                active: this.selectedNodeId === stage.node.nodeId,
                disabled: stage.muted || (!latest?.roomId && !latest?.publishedSnapshotId && !['waiting_approval','queued','pending'].includes(stage.displayStatus)),
                checkpoint: !!stage.node.checkpointBeforeStart,
                attemptCount: latest?.attemptSeq,
                muted: stage.muted,
                onSelect: () => void this.action(async()=>{
                    if (!latest || stage.muted) return;
                    this.selectedNodeId = stage.node.nodeId;
                    this.renderTopology(view,layers);
                    if (latest.status==='waiting_approval' && latest.reviewSnapshotId) return this.snapshot(latest.reviewSnapshotId);
                    if (['waiting_approval','queued','pending'].includes(latest.status)) {
                        const actions=chainElement('ol'); actions.className='swarm-node-list';
                        actions.append(this.node(view,latest,false));
                        this.show(actions);
                        return;
                    }
                    if (latest.roomId && stage.node.executor.nodeKind==='swarm_room') {
                        this.editing=true;await this.discussion(latest.roomId);
                    } else if (latest.publishedSnapshotId) await this.snapshot(latest.publishedSnapshotId);
                }),
            };
        }));
        this.topology.append(createSwarmStageGraph(graphLayers, t('room.workflow.children')));
    }
    private renderStageCards(view:IndexedView,stages:StageState[]) {
        const cards: HTMLElement[] = [];
        const inputRow = view.invocations.find(row => row.nodeId === '$input' && !row.scopeTag);
        if (inputRow) cards.push(this.node(view, inputRow, false));
        for (const stage of stages) {
            cards.push(this.stageCard(view, stage));
            for (const scoped of stage.scoped) cards.push(this.node(view, scoped, false));
        }
        this.nodes.replaceChildren(...cards);
    }
    private stageCard(view:IndexedView,stage:StageState): HTMLLIElement {
        if (stage.muted || !stage.latest) return this.mutedStageCard(view,stage);
        const card = this.node(view, stage.latest, false);
        if (stage.latest.attemptSeq > 1) {
            const count = chainElement('span', t('room.workflow.attemptCount', {attempt: stage.latest.attemptSeq}));
            count.className = 'swarm-node-card__meta';
            card.querySelector('.swarm-node-card__head')?.append(count);
        }
        if (stage.history.length) card.append(this.attemptHistory(view, stage.history));
        return card;
    }
    private mutedStageCard(view:IndexedView,stage:StageState): HTMLLIElement {
        const el = chainElement('li');
        const title = stage.node.executor.nodeKind==='swarm_room' ? stage.node.executor.settings.title : stage.node.nodeId;
        el.className = 'swarm-node-card';
        el.dataset.tone = statusTone(stage.displayStatus);
        if (stage.muted) el.dataset.muted = 'true';
        const head = chainElement('div'); head.className = 'swarm-node-card__head';
        head.append(chainElement('strong', title), createSwarmStatusBadge(t(`room.workflow.state.${stage.displayStatus}`), statusTone(stage.displayStatus)));
        el.append(head);
        const prior = stage.latest ? [stage.latest, ...stage.history] : stage.history;
        if (prior.length) el.append(this.attemptHistory(view, prior));
        return el;
    }
    private attemptHistory(view:IndexedView,rows:readonly NodeInvocation[]): HTMLElement {
        const details = chainElement('details');
        details.className = 'swarm-disclosure swarm-attempt-history';
        details.append(chainElement('summary', t('room.workflow.attemptHistory', {count: rows.length})));
        const list = chainElement('ol');
        list.className = 'swarm-attempt-history__list';
        let offset=0;
        const more=chainButton(t('room.chain.more'),()=>appendPage(),'ghost');
        const appendPage=()=>{
            const end=Math.min(offset+50,rows.length);
            while (offset<end) list.append(this.node(view,rows[offset++]!,true));
            more.hidden=offset===rows.length;
        };
        details.ontoggle=()=>{if (details.open && !offset) appendPage();};
        details.append(list,more);
        return details;
    }

    private async discussion(roomId:string,readOnly=true) {
        if (this.renderRoom) {
            if (this.room?.id===roomId && this.room.panel.parentElement===this.detail) return;
            await this.releaseRoom();
            if (this.disposed) return;
            const page=await this.renderRoom(roomId,readOnly);
            if (this.disposed || !this.visible) {
                this.editing=false;
                await page.destroy();
                return;
            }
            const panel=chainElement('div');
            panel.className='room-workflow-discussion';
            this.room={id:roomId,page,panel};this.detail.replaceChildren(panel);
            await page.mount(panel);
            return;
        }
        await this.transcript(roomId);
    }
    private async transcript(roomId:string) {
        const room=await this.readRoom?.(roomId);
        if (this.disposed || !room) return;
        const list=chainElement('ol');
        for(const m of room.messages.filter(m=>m.speaker!=='user')) {
            const li=chainElement('li');li.append(chainElement('strong',m.speaker),chainElement('pre',m.text));list.append(li);
        }
        this.detail.replaceChildren(chainElement('h4',t('room.chain.transcript')),list);
        const native=room.nativeSession;
        if(native && this.openNative) this.detail.append(chainButton(native.sessionId,()=>void this.action(()=>this.openNative!(native.profileId,native.sessionId))));
    }
    setVisible(visible:boolean) {this.visible=visible;this.room?.page.setVisible(visible);}
    canAutoClose(): boolean {
        return !this.operations.size && !this.forks.size && !(this.editing && !this.room) && this.room?.page.canAutoClose() !== false;
    }
    async destroy() {this.disposed=true;await this.releaseRoom();}
    private async releaseRoom() {
        const old=this.room;this.room=undefined;
        await old?.page.destroy();
    }

    private renderSummary(view:View,stages:StageState[]) {
        const {limit,spent,reserved,overReservation}=view.budget;
        const meter = createSwarmBudgetMeter({
            label: t('room.workflow.budget'),
            summary: t('room.workflow.usage',{spent,reserved,limit}),
            spent,
            reserved,
            limit,
            overReservationText: overReservation ? t('room.workflow.overReservation',{tokens:overReservation}) : undefined,
        });
        const controls = chainElement('div'); controls.className = 'swarm-run-summary__controls';
        const actions = chainElement('div'); actions.className = 'swarm-inline-actions';
        actions.append(this.button('room.workflow.audit',()=>this.audit(),'ghost'),
            this.button('room.chain.refresh',()=>this.refresh(),'ghost'));
        if (view.invocations.some(row=>['queued','running','waiting_approval','paused_auth','paused_human'].includes(row.status)))
            actions.append(this.button('room.workflow.cancel',()=>this.command({kind:'cancel'}),'danger'));
        this.branchControls(view, controls);
        appendPartialWarning(controls,stages);
        controls.append(actions);
        this.summary.replaceChildren(meter, controls);
    }

    private branchName(view:View,id:string) {
        const index=view.branches?.findIndex(row=>row.branchId===id) ?? -1;
        return index===0?t('room.workflow.mainBranch'):t('room.workflow.branchNumber',{number:index+1});
    }

    private branchControls(view:View, host:HTMLElement) {
        if (!view.branches || view.branches.length<2) return;
        const group = chainElement('div'); group.className = 'swarm-branch-controls';
        const select=chainElement('select');
        for (const b of view.branches) select.append(new Option(this.branchName(view,b.branchId),b.branchId));
        select.value=this.branchId;
        select.onchange=()=>void this.action(()=>this.openBranch(select.value));
        group.append(label(t('room.workflow.branch'),select),this.button('room.workflow.compare',async()=>{
            const others=chainElement('select');
            for (const b of view.branches!.filter(b=>b.branchId!==this.branchId))
                others.append(new Option(this.branchName(view,b.branchId),b.branchId));
            const result=chainElement('div');result.className='room-workflow-comparison';
            const compare=async()=>{const panels=await Promise.all([this.branchId,others.value].map(id=>this.comparisonPanel(id,view)));
                result.replaceChildren(...panels);};
            others.onchange=()=>void this.action(compare);
            this.show(label(t('room.workflow.compareWith'),others),result);await compare();
        },'secondary'));
        host.append(group);
    }

    private async comparisonPanel(branchId:string,view:View) {
        const scope={...this.scope(),branchId},state=await this.api.readBranch(scope),panel=chainElement('section');
        panel.className='swarm-comparison-col';
        panel.append(chainElement('h4',this.branchName(view,branchId)));
        const {stages}=computeStageStates(state.plan,state.invocations);
        appendPartialWarning(panel,stages);
        const parents=new Set(stages.flatMap(stage=>stage.node.dependsOn));
        const leaves=stages.filter(stage=>!parents.has(stage.node.nodeId));
        const outputs=await Promise.all(leaves.map(async ({node,latest:row,displayStatus})=>{
            const box=chainElement('article');
            box.className='swarm-board-entry';
            const head=chainElement('div'); head.className='swarm-board-entry__head';
            head.append(chainElement('strong',node.executor.nodeKind==='swarm_room'?node.executor.settings.title:node.nodeId),
                createSwarmStatusBadge(t(`room.workflow.state.${displayStatus}`), statusTone(displayStatus)));
            box.append(head);
            if ((displayStatus==='completed' || displayStatus==='partial_completed') && row?.publishedSnapshotId) {
                const board=await this.api.readSnapshot({...scope,snapshotId:row.publishedSnapshotId});
                for (const entry of board.entries) box.append(chainElement('h5',entry.title),chainElement('p',entry.body));
            }
            return box;
        }));
        panel.append(...outputs);return panel;
    }

    private async fork(snapshotId:string) {
        const ids=this.forks.get(snapshotId) ?? {operationId:randomUUID(),newBranchId:randomUUID()};
        this.forks.set(snapshotId,ids);
        const result=await this.api.change({...this.scope(),...ids,kind:'fork',snapshotId});
        this.changed?.();await this.openBranch(result.branchId);this.forks.delete(snapshotId);
    }

    private node(view:IndexedView,row:NodeInvocation,historical:boolean) {
        const el=chainElement('li'), spec=view.nodesById.get(row.nodeId);
        const title=spec?.executor.nodeKind==='swarm_room'?spec.executor.settings.title:spec?.nodeId ?? t('room.chain.input');
        el.className='swarm-node-card';
        el.dataset.tone=statusTone(row.status);
        if (historical) el.dataset.historical='true';
        const head=chainElement('div'); head.className='swarm-node-card__head';
        head.append(chainElement('strong',title), createSwarmStatusBadge(t(`room.workflow.state.${row.status}`), statusTone(row.status)));
        if (historical) {
            const hist=chainElement('span',t('room.workflow.historicalAttempt',{attempt:row.attemptSeq}));
            hist.className='swarm-node-card__meta';
            head.append(hist);
        }
        el.append(head);
        if (!row.inherited && row.statusSince && row.publishedSnapshotId && spec?.executor.nodeKind==='deterministic_gate' &&
            (row.status==='completed' || row.errorCode==='GATE_REJECTED')) {
            const date=new Date(row.statusSince);
            const stamp=chainElement('time',t('room.workflow.gateTime',{time:date.toLocaleString(undefined,{timeZoneName:'short'})}));
            stamp.className='swarm-node-card__meta';
            stamp.dateTime=date.toISOString();el.append(stamp);
        }
        if (row.status==='partial_completed') {
            const hint=chainElement('p',t('room.workflow.partialHint')); hint.className='swarm-callout swarm-callout--warning';
            if (row.errorCode) hint.append(' · ',row.errorCode);
            el.append(hint);
        } else if (row.status==='queued' && row.errorCode==='WORKFLOW_RATE_QUEUED')
            el.append(chainElement('p',t('room.workflow.rateQueued')));
        else if (row.errorCode) this.nodeError(el,view,row,spec);
        const actions=chainElement('div'); actions.className='swarm-node-card__actions';
        for (const snapshotId of view.snapshotsByInvocation.get(row.invocationId) ?? [])
            actions.append(this.button(row.nodeId==='$input'?'room.chain.input':'room.chain.board',()=>this.snapshot(snapshotId),'secondary'));
        if (spec?.executor.nodeKind==='swarm_room') actions.append(this.button('room.workflow.audit',()=>this.audit(undefined,undefined,row.invocationId),'ghost'));
        if (!this.focusId && row.roomId && spec?.executor.nodeKind==='swarm_room') actions.append(this.button('room.chain.transcript',async()=>{
            this.editing=true;await this.discussion(row.roomId!);
        },'secondary'));
        if (!historical) {
            if (row.status==='waiting_approval') this.checkpoint(actions,view,row);
            if (row.status==='running' && spec?.executor.nodeKind==='swarm_room') actions.append(this.button('room.workflow.pause',()=>this.command({kind:'pauseRunningNode',invocationId:row.invocationId}),'warning'));
            if (row.status==='paused_human') actions.append(this.button('room.workflow.steer',()=>this.editBoard(view,row),'primary'));
            if (row.status==='paused_auth') {
                const hint=chainElement('p',t('room.workflow.authHint')); hint.className='swarm-callout swarm-callout--warning';
                el.append(hint);
                actions.append(this.button('room.workflow.resumeAuth',()=>this.command({kind:'resumeAuth',invocationId:row.invocationId}),'warning'));
            }
            if (!row.inherited && !row.scopeTag && row.errorCode!=='EXTERNAL_RECEIPT_UNKNOWN' && row.status==='blocked') {
                if (row.errorCode==='BUDGET_EXCEEDED') this.budgetRetry(el,view,row);
                else actions.append(this.button('room.workflow.retry',()=>this.command({kind:'retry',invocationId:row.invocationId}),'warning'));
            }
        }
        if (actions.childElementCount) el.append(actions);
        return el;
    }
    private budgetRetry(el:HTMLElement,view:View,row:NodeInvocation) {
        const used=view.budget.spent+view.budget.reserved;
        const base=Math.max(view.budget.limit,used);
        const remaining=Math.max(0,view.budget.limit-used);
        const defaultAdd=Math.ceil(Math.max(50_000,Math.round(view.budget.limit*0.25))/10_000)*10_000;
        const box=chainElement('div'); box.className='swarm-callout swarm-callout--warning';
        box.append(chainElement('p',t('room.workflow.budgetRetryHint',{spent:view.budget.spent,limit:view.budget.limit,remaining})));
        const controls=chainElement('div'); controls.className='swarm-budget-retry';
        const input=chainElement('input'); input.type='number'; input.min='1'; input.step='10000'; input.value=String(defaultAdd);
        const preview=chainElement('span',t('room.workflow.budgetAfterAdd',{total:base+defaultAdd}));
        preview.className='swarm-node-card__meta';
        input.oninput=()=>{
            const add=Number.parseInt(input.value,10);
            preview.textContent=Number.isSafeInteger(add) && add>0 ? t('room.workflow.budgetAfterAdd',{total:base+add}) : '';
        };
        const submit=this.button('room.workflow.raiseBudgetAndRetry',()=>{
            const add=Number.parseInt(input.value,10);
            if (!Number.isSafeInteger(add) || add<=0) throw Object.assign(new Error('ROOM_BUDGET_BELOW_USAGE'),{code:'ROOM_BUDGET_BELOW_USAGE'});
            return this.command({kind:'retry',invocationId:row.invocationId,tokenBudgetLimit:base+add});
        },'primary');
        controls.append(label(t('room.workflow.addBudgetTokens'),input),preview,submit);
        box.append(controls);
        el.append(box);
    }
    private nodeError(el:HTMLElement,view:IndexedView,row:NodeInvocation,spec:RunnableNode|undefined) {
        const gate=spec?.executor;
        const box=chainElement('div'); box.className='swarm-callout swarm-callout--danger';
        if (row.status==='blocked' && row.errorCode==='GATE_REJECTED' &&
            gate?.nodeKind==='deterministic_gate' && gate.registeredGateId==='evidence-present') {
            box.append(chainElement('p',t('room.workflow.evidenceGateRejected',{code:row.errorCode})));
            const input=row.pinnedSnapshotIds.find(id=>view.inputs.has(id));
            if (input) box.append(this.button('room.workflow.reviewOriginalInput',()=>this.snapshot(input),'secondary'));
            el.append(box);
            return;
        }
        box.append(chainElement('p',t('room.chain.error',{code:row.errorCode!})));
        el.append(box);
    }

    private async handoff(view:View,row:NodeInvocation){
        const {chooseBoard,reviewSwarm}=await import('../superadmin/handoff');
        const port=this.handoffs!,board=await chooseBoard(port);
        if(!board)return;
        const input={...this.scope(),invocationId:row.invocationId,snapshotId:row.reviewSnapshotId!,
            confirmDigest:view.confirmDigest,boardId:board.boardId};
        const proposal=await port.previewSwarmHandoff!(input);
        if(!await reviewSwarm(proposal))return;
        await port.confirmSwarmHandoff!(input,{requestId:proposal.requestId,digest:proposal.digest});
        this.changed?.();
        await this.refresh();
    }

    private checkpoint(el:HTMLElement,view:View,row:NodeInvocation) {
        if (row.proposedPlan) {
            el.append(this.button('room.workflow.reviewSubplan',()=>this.reviewSubplan(view,row),'primary'));
            return;
        }
        if (row.reviewSnapshotId) el.append(this.button('room.chain.board',()=>this.snapshot(row.reviewSnapshotId!),'secondary'));
        if (row.errorCode==='REDUCER_CONFLICT') {el.append(this.button('room.workflow.editBoard',()=>this.editBoard(view,row),'warning'));return;}
        if(row.reviewSnapshotId && this.handoffs?.previewSwarmHandoff)
            el.append(this.button('handoff.approve',()=>this.handoff(view,row),'secondary'));
        el.append(this.button('room.chain.continue',()=>this.command({kind:'approve',invocationId:row.invocationId,
            confirmDigest:view.confirmDigest,snapshotId:row.reviewSnapshotId ?? ''}),'primary'),
        this.button('room.workflow.editBoard',()=>this.editBoard(view,row),'warning'));
        if (!['REVISION_LIMIT','MAX_ITERATIONS_REACHED'].includes(row.errorCode ?? '')) el.append(this.button('room.chain.editMembers',()=>this.editPlan(view,row),'ghost'));
    }
    private async reviewSubplan(view:View,row:NodeInvocation) {
        const preview=await this.api.preview({...this.scope(),plan:row.proposedPlan!,evidenceEntryIds:[]});
        const plan=preview.resolvedPlan,list=chainElement('ul');
        for (const node of plan.nodes) {
            const el=chainElement('li'),executor=node.executor;
            el.append(chainElement('strong',executor.nodeKind==='swarm_room'?executor.settings.title:node.nodeId));
            if (executor.nodeKind==='swarm_room') for (const m of executor.settings.members)
                el.append(chainElement('p',[m.alias,m.role,m.instructions,m.target.id,m.modelId].filter(Boolean).join(' · ')));
            else el.append(chainElement('p',executor.nodeKind==='deterministic_gate'?executor.registeredGateId:
                executor.nodeKind==='external_agent'?executor.bindingId:executor.nodeKind));
            list.append(el);
        }
        const policy=view.plan.policy;
        this.show(chainElement('h4',plan.title),chainElement('p',t('room.workflow.inheritedLimits',{tokens:policy.rootTokenBudget,
            depth:policy.maxDepth,concurrency:policy.maxConcurrency})),list,this.button('room.workflow.confirmSubplan',()=>this.command({kind:'approveSubplan',
            invocationId:row.invocationId,snapshotId:row.reviewSnapshotId!,confirmDigest:preview.confirmDigest,expectedConfirmDigest:view.confirmDigest})));
    }

    private async command(command:Command) {
        const key=JSON.stringify([this.view?.confirmDigest,command]), operationId=this.operations.get(key) ?? randomUUID();
        this.operations.set(key,operationId);
        await this.api.change({...this.scope(),operationId,...command});
        this.changed?.();this.operations.delete(key);
        this.editing=false;await this.releaseRoom();this.detail.replaceChildren();await this.refresh();
    }
    private show(...children:HTMLElement[]) {
        void this.releaseRoom();
        this.editing=true;this.evidence.hidden=true;this.evidence.replaceChildren();
        const footer=chainElement('div'); footer.className='swarm-detail-panel__footer';
        footer.append(chainButton(t('room.workflow.close'),()=>{this.editing=false;this.detail.replaceChildren();this.evidence.hidden=true;this.evidence.replaceChildren();},'ghost'));
        this.detail.replaceChildren(...children,footer);
    }
    private async editBoard(view:View,row:NodeInvocation) {
        const invocationId=row.invocationId,entries=await this.api.readEntries({...this.scope(),invocationId,query:{kind:'search_blackboard',query:'',filters:{}}});
        const title=chainElement('input'),body=chainElement('textarea'),list=chainElement('div');
        body.rows=4; list.className='swarm-supersede-list';
        const choices=entries.map(({entry})=>{
            const check=chainElement('input');check.type='checkbox';
            const item=label(entry.title,check); item.className='swarm-checkbox-field';
            list.append(item);
            return {check,id:entry.entryId};
        });
        this.show(label(t('room.workflow.editTitle'),title),label(t('room.workflow.instruction'),body),list,
            this.button(row.status==='paused_human'?'room.workflow.steer':'room.workflow.editBoard',async()=>{
                if (!title.value.trim() || !body.value.trim()) throw Object.assign(new Error('EMPTY_OVERRIDE'),{code:'EMPTY_OVERRIDE'});
                const edits:HumanBoardEdit[]=[{title:title.value,body:body.value,citations:[],supersedes:choices.filter(c=>c.check.checked).map(c=>c.id)}];
                return this.command(row.status==='paused_human'?{kind:'injectHumanSteerAndResume',invocationId,edits}:
                    {kind:'editBlackboardAndApprove',invocationId,edits,snapshotId:row.reviewSnapshotId ?? '',confirmDigest:view.confirmDigest});
            },'primary'));
    }

    private async editPlan(view:View,row:NodeInvocation) {
        const targets=await this.targets(), choices=view.plan.nodes.filter(n=>n.executor.nodeKind==='swarm_room' &&
            !view.invocations.some(r=>!r.inherited && r.nodeId===n.nodeId && (r.status!=='waiting_approval' || ['REVISION_LIMIT','MAX_ITERATIONS_REACHED'].includes(r.errorCode ?? ''))));
        const select=chainElement('select'),form=chainElement('div');
        for (const n of choices) if (n.executor.nodeKind==='swarm_room') select.append(new Option(n.executor.settings.title,n.nodeId));
        select.value=row.nodeId;
        const render=()=>{const node=choices.find(n=>n.nodeId===select.value);if (node) this.editStage(form,targets,view,row,node);};
        select.onchange=render;render();this.show(label(t('room.workflow.stage'),select),form);
    }
    private editStage(form:HTMLElement,targets:RoomTarget[],view:View,row:NodeInvocation,node:RunnableNode) {
        if (node.executor.nodeKind!=='swarm_room') return;
        const executor=structuredClone(node.executor),members=executor.settings.members;
        const list=chainElement('ul'),fallback=chainElement('input');
        fallback.value=executor.fallbackModels.join(', ');
        const render=()=>list.replaceChildren(...members.map((member,index)=>editMember(member,targets,()=>{members.splice(index,1);render();})));
        render();
        const review=this.button('room.chain.recheck',async()=>{
            const revision={expectedConfirmDigest:view.confirmDigest,replacements:[{nodeId:node.nodeId,
                executor:{...executor,fallbackModels:fallback.value.split(',').map(x=>x.trim()).filter(Boolean)}}]};
            await this.confirmRevision(row,revision);
        },'primary');
        list.className='room-chain-member-editor';
        form.replaceChildren(list,chainButton(t('room.chain.addMember'),()=>{addMember(members,targets);render();},'secondary'),
            label(t('room.workflow.fallbacks'),fallback),review);
    }
    private async confirmRevision(row:NodeInvocation,revision:PendingPlanRevision) {
        const result=await this.api.previewRevision({...this.scope(),invocationId:row.invocationId,revision});
        const node=result.resolvedPlan.nodes.find(n=>n.nodeId===revision.replacements[0]!.nodeId)!;
        if (node.executor.nodeKind!=='swarm_room') return;
        const {settings,fallbackModels}=node.executor;
        this.show(chainElement('h4',settings.title),...settings.members.map(member=>chainElement('p',
            [member.displayName ?? member.alias,t(member.role==='moderator'?'room.chain.moderator':'room.chain.participant'),
                member.target.id,member.modelId,member.instructions].filter(Boolean).join(' · '))),
            ...(fallbackModels.length?[chainElement('p',t('room.workflow.fallbacks')+' · '+fallbackModels.join(', '))]:[]),
            this.button('room.workflow.approveRevision',()=>this.command({kind:'approve',invocationId:row.invocationId,
                snapshotId:row.reviewSnapshotId ?? '',confirmDigest:result.confirmDigest,planRevision:revision}),'primary'));
    }

    private async snapshot(id:string) {
        const review=await this.api.readSnapshot({...this.scope(),snapshotId:id});
        const consensus=chainElement('details'),diff=chainElement('details'),urgent:HTMLElement[]=[];
        consensus.className='swarm-disclosure'; diff.className='swarm-disclosure';
        consensus.append(chainElement('summary',t('room.workflow.otherEntries')));
        diff.append(chainElement('summary',t('room.workflow.diff')));
        const names=new Map(review.entries.map(entry=>[entry.entryId,entry.title]));
        for (const kind of ['added','modified','removed','overturned','deadEnds'] as const) {
            const items=review.diff[kind];
            if (items.length) {
                const line=chainElement('p',t(`room.workflow.diff.${kind}`,{items:items.map(id=>names.get(id) ?? id).join(', ')}));
                line.className='swarm-diff-line'; line.dataset.kind=kind;
                diff.append(line);
            }
        }
        for (const entry of review.entries) {
            const item=this.entry(id,entry,review.citations);
            if (entry.status==='disputed' || entry.kind==='open_question' || entry.status==='invalidated') urgent.push(item);
            else consensus.append(item);
        }
        this.show(...urgent,diff,consensus,this.button('room.workflow.fork',()=>this.fork(id),'secondary'));
    }

    private entry(snapshotId:string,entry:BlackboardEntry,citations:WorkflowSnapshotReview['citations']) {
        const el=chainElement('article'); el.className='swarm-board-entry';
        if (entry.status==='disputed' || entry.status==='invalidated') el.dataset.tone='danger';
        else if (entry.kind==='open_question') el.dataset.tone='warning';
        const head=chainElement('div'); head.className='swarm-board-entry__head';
        head.append(chainElement('h4',entry.title));
        if (entry.status==='disputed' || entry.status==='invalidated')
            head.append(createSwarmStatusBadge(t(`room.workflow.entry.${entry.status}`),'danger'));
        if (entry.kind==='open_question')
            head.append(createSwarmStatusBadge(t('room.workflow.entry.openQuestion'),'warning'));
        el.append(head,chainElement('p',entry.body));
        const refs=chainElement('div'); refs.className='swarm-inline-actions';
        for (const id of entry.citations) {
            const ref=citations.find(c=>c.entryId===id);
            if (!ref) {refs.append(chainElement('span',id));continue;}
            const button=chainButton(t('room.workflow.citation',{title:ref.title}),()=>void this.action(async()=>{
                const review=await this.api.readSnapshot({...this.scope(),snapshotId:ref.snapshotId});
                const origin=review.entries.find(item=>item.entryId===id);
                if (origin) {
                    const source=this.entry(ref.snapshotId,origin,[]);
                    this.evidence.replaceChildren(source,chainButton(t('room.workflow.close'),()=>{this.evidence.hidden=true;button.focus();},'ghost'));
                    this.evidence.hidden=false;this.evidence.setAttribute('aria-label',ref.title);
                    const ranges=entry.citationLines?.filter(r=>r.entryId===id) ?? [];
                    if (ranges.length) {
                        for (const range of ranges) await this.source(source,ref.snapshotId,range.blobSha,range);
                    } else if (origin.provenance.sourceBlobShas?.[0]) await this.source(source,ref.snapshotId,origin.provenance.sourceBlobShas[0]);

                }
            }),'secondary');
            refs.append(button);
        }
        for (const sha of entry.provenance.sourceBlobShas ?? [])
            refs.append(this.button('room.workflow.source',()=>this.source(el,snapshotId,sha),'ghost'));
        if (refs.childElementCount) el.append(refs);
        return el;
    }

    private async source(el:HTMLElement,snapshotId:string,blobSha:string,range?:{startLine:number;endLine:number}) {
        const text=chainElement('pre');let start=range?.startLine ?? 1;
        const more=this.button('room.chain.more',()=>page());
        const page=async()=>{
            const data=await this.api.readSource({...this.scope(),snapshotId,blobSha,startLine:start,endLine:start+39});
            if (data.encoding && !text.childNodes.length) text.append(chainElement('strong',t('room.workflow.binaryHex')+'\n'));
            for (const [i,line] of data.lines.entries()) {
                const number=start+i,content=number+'  '+line+'\n';
                text.append(range && number>=range.startLine && number<=range.endLine?chainElement('mark',content):document.createTextNode(content));
            }
            start+=data.lines.length;more.hidden=start>data.totalLines;
        };
        await page();el.append(text,more);
    }
    private async audit(after?:string,list=chainElement('ul'),invocationId?:string) {
        const spans=await this.api.listAudit({...this.scope(),after,limit:50,...(invocationId?{invocationId,kind:'model' as const}:{})});
        for (const span of spans) {
            const li=chainElement('li');li.append(chainButton(span.kind+' · '+span.operationId,()=>void this.action(async()=>{
                const details=await this.api.readAudit({...this.scope(),spanId:span.spanId,withContext:!!invocationId});
                li.querySelector('pre')?.remove();li.append(chainElement('pre',JSON.stringify(details,null,2)));
            })));list.append(li);
        }
        this.show(list,...(spans.length===50?[this.button('room.chain.more',()=>this.audit(spans.at(-1)!.spanId,list,invocationId))]:[]));
    }
}
