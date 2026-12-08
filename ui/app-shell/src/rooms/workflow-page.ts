import {randomUUID,t} from '@nestos/common';
import type {BlackboardEntry,HumanBoardEdit,NodeInvocation,PendingPlanRevision,RoomTarget,RoomWorkflowCommand,
    RoomWorkflowOperatorPort,WorkflowSnapshotReview,RoomView,RunnableNode} from '@nestos/app-contracts/services';
import {addMember,chainButton,chainElement,editMember,label} from './chain-plan';
import type {RoomPage} from './page';

type View=Awaited<ReturnType<RoomWorkflowOperatorPort['readBranch']>>;
type Command=RoomWorkflowCommand extends infer C ? C extends RoomWorkflowCommand ? Omit<C,'operationId'|'runId'|'branchId'|'projectId'>:never:never;
type Action=(work:()=>Promise<unknown>)=>Promise<void>;

export class WorkflowRunPage {
    readonly element=chainElement('section');
    private readonly heading=chainElement('h3');
    private readonly summary=chainElement('div');
    private readonly nodes=chainElement('ol');
    private readonly topology=chainElement('nav');
    private readonly detail=chainElement('div');
    private readonly evidence=chainElement('aside');
    private readonly operations=new Map<string,string>();
    private previous?:string;
    private view?:View;
    private readonly forks=new Map<string,{operationId:string;newBranchId:string}>();
    private editing=false;
    private room?:{id:string;page:RoomPage;panel:HTMLElement};

    constructor(private readonly api:RoomWorkflowOperatorPort,private readonly projectId:string,private readonly runId:string,
        private readonly branchId:string,private readonly targets:()=>Promise<RoomTarget[]>,private readonly title:(title:string)=>void,
        private readonly action:Action, private readonly schedule:(active:boolean)=>void,private readonly openBranch:(id:string)=>Promise<void>,
        private readonly focusId?:string,private readonly readRoom?:(id:string)=>Promise<RoomView>,
        private readonly openNative?:(profile:string,session:string)=>Promise<void>,private readonly changed?:()=>void,
        private readonly renderRoom?:(id:string,readOnly:boolean)=>RoomPage,private readonly initial?:View) {
        const review=chainElement('div');review.className='room-workflow-review';
        this.topology.className='room-workflow-progress';this.topology.setAttribute('aria-label',t('room.workflow.children'));
        this.evidence.hidden=true;review.append(this.detail,this.evidence);this.element.append(this.heading,this.summary,this.topology,this.nodes,review);
    }
    private scope() {return {projectId:this.projectId,branchId:this.branchId,runId:this.runId,operationId:randomUUID()};}
    private button(key:Parameters<typeof t>[0],work:()=>Promise<unknown>) {return chainButton(t(key),()=>void this.action(work));}

    async refresh():Promise<boolean> {
        const view=!this.view && this.initial?this.initial:await this.api.readBranch(this.scope());
        const identity=JSON.stringify([view.confirmDigest,view.invocations,view.budget,view.snapshots,view.branches]);
        const changed=this.previous!==identity;
        this.view=view;
        if (view.plan.nodes.length===1 && view.plan.nodes[0]?.lifecycleMode==='interactive') {
            const live=[...view.invocations].reverse().find(row=>row.nodeId===view.plan.nodes[0]!.nodeId && row.roomId);
            this.element.classList.add('room-workflow--compact');this.title(view.plan.title);
            if (live?.roomId) await this.discussion(live.roomId,false);
            this.schedule(false);return changed;
        }
        if(this.focusId) {
            const row=view.invocations.find(i=>i.invocationId===this.focusId);
            if(!row) throw Error(t('room.workflow.missingStage'));
            const spec=view.plan.nodes.find(n=>n.nodeId===row.nodeId);
            this.previous=identity;this.view=view;this.title(spec?.executor.nodeKind==='swarm_room'?spec.executor.settings.title:row.nodeId);
            this.nodes.replaceChildren(this.node(view,row,false));this.heading.textContent=view.plan.title;
            if((changed || row.status==='running') && !this.editing && row.roomId && spec?.executor.nodeKind==='swarm_room' && row.status!=='queued')
                await this.discussion(row.roomId);
            this.schedule(row.status==='queued' || row.status==='running');return changed;
        }
        if (changed) {
            this.previous=identity;this.view=view;
            this.heading.textContent=view.plan.title;this.title(view.plan.title);
            this.renderSummary(view);
            this.renderTopology(view);
            const latest=new Map<string,number>();
            for (const row of view.invocations) if (!row.scopeTag)
                latest.set(row.nodeId,Math.max(row.attemptSeq,latest.get(row.nodeId) ?? 0));
            this.nodes.replaceChildren(...view.invocations.map(row=>this.node(view,row,!row.scopeTag && row.attemptSeq<latest.get(row.nodeId)!)));
            if (!this.editing) this.detail.replaceChildren();
        }
        const active=view.invocations.some(row=>!['completed','partial_completed','blocked','canceled'].includes(row.status));
        this.schedule(active);
        return active;
    }
    private renderTopology(view:View) {
        this.topology.replaceChildren();
        if (view.plan.nodes.length<2 || this.focusId) return;
        for (const node of view.plan.nodes) {
            const latest=[...view.invocations].reverse().find(row=>row.nodeId===node.nodeId && !row.scopeTag);
            const name=node.executor.nodeKind==='swarm_room'?node.executor.settings.title:node.nodeId;
            const button=chainButton(name,()=>void this.action(async()=>{
                if (!latest) return;
                if (latest.status==='waiting_approval' && latest.reviewSnapshotId) return this.snapshot(latest.reviewSnapshotId);
                if (['waiting_approval','queued','pending'].includes(latest.status)) {
                    const actions=chainElement('ol');actions.append(this.node(view,latest,false));
                    this.show(actions);
                    return;
                }
                if (latest.roomId && node.executor.nodeKind==='swarm_room') {
                    this.editing=true;await this.discussion(latest.roomId);
                } else if (latest.publishedSnapshotId) await this.snapshot(latest.publishedSnapshotId);
            }));
            button.disabled=!latest?.roomId && !latest?.publishedSnapshotId;
            button.title=t(`room.workflow.state.${latest?.status ?? 'pending'}`);
            this.topology.append(button);
        }
    }

    private async discussion(roomId:string,readOnly=true) {
        if (this.renderRoom) {
            if (this.room?.id===roomId && this.room.panel.parentElement===this.detail) return;
            await this.releaseRoom();
            const page=this.renderRoom(roomId,readOnly),panel=chainElement('div');
            panel.className='room-workflow-discussion';
            this.room={id:roomId,page,panel};this.detail.replaceChildren(panel);
            await page.mount(panel);
            return;
        }
        const room=await this.readRoom?.(roomId);
        if (!room) return;
        const list=chainElement('ol');
        for(const m of room.messages.filter(m=>m.speaker!=='user')) {
            const li=chainElement('li');li.append(chainElement('strong',m.speaker),chainElement('pre',m.text));list.append(li);
        }
        this.detail.replaceChildren(chainElement('h4',t('room.chain.transcript')),list);
        const native=room.nativeSession;
        if(native && this.openNative) this.detail.append(chainButton(native.sessionId,()=>void this.action(()=>this.openNative!(native.profileId,native.sessionId))));
    }
    setVisible(visible:boolean) {this.room?.page.setVisible(visible);}
    async destroy() {await this.releaseRoom();}
    private async releaseRoom() {
        const old=this.room;this.room=undefined;
        await old?.page.destroy();
    }

    private renderSummary(view:View) {
        const {limit,spent,reserved}=view.budget;
        const budget=chainElement('progress');budget.max=limit;budget.value=Math.min(limit,spent+reserved);
        budget.setAttribute('aria-label',t('room.workflow.budget'));
        this.summary.replaceChildren(budget,chainElement('p',t('room.workflow.usage',{spent,reserved,limit})),
            this.button('room.workflow.audit',()=>this.audit()),this.button('room.chain.refresh',()=>this.refresh()));
        if (view.budget.overReservation) this.summary.append(chainElement('p',t('room.workflow.overReservation',{tokens:view.budget.overReservation})));
        this.branchControls(view);
        if (view.invocations.some(row=>['queued','running','waiting_approval','paused_auth','paused_human'].includes(row.status)))
            this.summary.append(this.button('room.workflow.cancel',()=>this.command({kind:'cancel'})));
    }

    private branchName(view:View,id:string) {
        const index=view.branches?.findIndex(row=>row.branchId===id) ?? -1;
        return index===0?t('room.workflow.mainBranch'):t('room.workflow.branchNumber',{number:index+1});
    }

    private branchControls(view:View) {
        if (!view.branches || view.branches.length<2) return;
        const select=chainElement('select');
        for (const b of view.branches) select.append(new Option(this.branchName(view,b.branchId),b.branchId));
        select.value=this.branchId;
        select.onchange=()=>void this.action(()=>this.openBranch(select.value));
        this.summary.append(label(t('room.workflow.branch'),select),this.button('room.workflow.compare',async()=>{
            const others=chainElement('select');
            for (const b of view.branches!.filter(b=>b.branchId!==this.branchId))
                others.append(new Option(this.branchName(view,b.branchId),b.branchId));
            const result=chainElement('div');result.className='room-workflow-comparison';
            const compare=async()=>{const panels=await Promise.all([this.branchId,others.value].map(id=>this.comparisonPanel(id,view)));
                result.replaceChildren(...panels);};
            others.onchange=()=>void this.action(compare);
            this.show(label(t('room.workflow.compareWith'),others),result);await compare();
        }));
    }

    private async comparisonPanel(branchId:string,view:View) {
        const scope={...this.scope(),branchId},state=await this.api.readBranch(scope),panel=chainElement('section');
        panel.append(chainElement('h4',this.branchName(view,branchId)));
        const leaves=state.plan.nodes.filter(node=>!state.plan.nodes.some(n=>n.dependsOn.includes(node.nodeId)));
        const outputs=await Promise.all(leaves.map(async node=>{
            const row=state.invocations.filter(r=>r.nodeId===node.nodeId).at(-1),box=chainElement('article');
            box.append(chainElement('strong',node.executor.nodeKind==='swarm_room'?node.executor.settings.title:node.nodeId),
                chainElement('span',' · '+t(`room.workflow.state.${row?.status ?? 'pending'}`)));
            if (row?.status==='completed' && row.publishedSnapshotId) {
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

    private node(view:View,row:NodeInvocation,historical:boolean) {
        const el=chainElement('li'), spec=view.plan.nodes.find(n=>n.nodeId===row.nodeId);
        const title=spec?.executor.nodeKind==='swarm_room'?spec.executor.settings.title:spec?.nodeId ?? t('room.chain.input');
        el.append(chainElement('strong',title),chainElement('span',' · '+t(`room.workflow.state.${row.status}`)));
        if (!row.inherited && row.statusSince && row.publishedSnapshotId && spec?.executor.nodeKind==='deterministic_gate' &&
            (row.status==='completed' || row.errorCode==='GATE_REJECTED')) {
            const date=new Date(row.statusSince);
            const stamp=chainElement('time',t('room.workflow.gateTime',{time:date.toLocaleString(undefined,{timeZoneName:'short'})}));
            stamp.dateTime=date.toISOString();el.append(chainElement('br'),stamp);
        }
        if (historical) el.append(chainElement('span',t('room.workflow.historicalAttempt',{attempt:row.attemptSeq})));
        if (row.errorCode) this.nodeError(el,view,row,spec);
        for (const snapshot of view.snapshots.filter(s=>s.producer.invocationId===row.invocationId))
            el.append(this.button(row.nodeId==='$input'?'room.chain.input':'room.chain.board',()=>this.snapshot(snapshot.snapshotId)));
        if (spec?.executor.nodeKind==='swarm_room') el.append(this.button('room.workflow.audit',()=>this.audit(undefined,undefined,row.invocationId)));
        if (!this.focusId && row.roomId && spec?.executor.nodeKind==='swarm_room') el.append(this.button('room.chain.transcript',async()=>{
            this.editing=true;await this.discussion(row.roomId!);
        }));
        if (historical) return el;
        if (row.status==='waiting_approval') this.checkpoint(el,view,row);
        if (row.status==='running' && spec?.executor.nodeKind==='swarm_room') el.append(this.button('room.workflow.pause',()=>this.command({kind:'pauseRunningNode',invocationId:row.invocationId})));
        if (row.status==='paused_human') el.append(this.button('room.workflow.steer',()=>this.editBoard(view,row)));
        if (row.status==='paused_auth') el.append(chainElement('p',t('room.workflow.authHint')),
            this.button('room.workflow.resumeAuth',()=>this.command({kind:'resumeAuth',invocationId:row.invocationId})));
        if (!row.inherited && !row.scopeTag && row.errorCode!=='EXTERNAL_RECEIPT_UNKNOWN' && row.status==='blocked') el.append(this.button('room.workflow.retry',()=>this.command({kind:'retry',invocationId:row.invocationId})));
        return el;
    }
    private nodeError(el:HTMLElement,view:View,row:NodeInvocation,spec:RunnableNode|undefined) {
        const gate=spec?.executor;
        if (row.status==='blocked' && row.errorCode==='GATE_REJECTED' &&
            gate?.nodeKind==='deterministic_gate' && gate.registeredGateId==='evidence-present') {
            el.append(chainElement('p',t('room.workflow.evidenceGateRejected',{code:row.errorCode})));
            const input=view.snapshots.find(s=>s.producer.nodeId==='$input' && row.pinnedSnapshotIds.includes(s.snapshotId));
            if (input) el.append(this.button('room.workflow.reviewOriginalInput',()=>this.snapshot(input.snapshotId)));
            return;
        }
        el.append(chainElement('p',t('room.chain.error',{code:row.errorCode!})));
    }

    private checkpoint(el:HTMLElement,view:View,row:NodeInvocation) {
        if (row.proposedPlan) {
            el.append(this.button('room.workflow.reviewSubplan',()=>this.reviewSubplan(view,row)));
            return;
        }
        if (row.reviewSnapshotId) el.append(this.button('room.chain.board',()=>this.snapshot(row.reviewSnapshotId!)));
        if (row.errorCode==='REDUCER_CONFLICT') {el.append(this.button('room.workflow.editBoard',()=>this.editBoard(view,row)));return;}
        el.append(this.button('room.chain.continue',()=>this.command({kind:'approve',invocationId:row.invocationId,
            confirmDigest:view.confirmDigest,snapshotId:row.reviewSnapshotId ?? ''})),
        this.button('room.workflow.editBoard',()=>this.editBoard(view,row)));
        if (!['REVISION_LIMIT','MAX_ITERATIONS_REACHED'].includes(row.errorCode ?? '')) el.append(this.button('room.chain.editMembers',()=>this.editPlan(view,row)));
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
        this.detail.replaceChildren(...children,chainButton(t('room.workflow.close'),()=>{this.editing=false;this.detail.replaceChildren();this.evidence.hidden=true;this.evidence.replaceChildren();}));
    }
    private async editBoard(view:View,row:NodeInvocation) {
        const invocationId=row.invocationId,entries=await this.api.readEntries({...this.scope(),invocationId,query:{kind:'search_blackboard',query:'',filters:{}}});
        const title=chainElement('input'),body=chainElement('textarea'),list=chainElement('div');
        const choices=entries.map(({entry})=>{
            const check=chainElement('input');check.type='checkbox';list.append(label(entry.title,check));
            return {check,id:entry.entryId};
        });
        this.show(label(t('room.workflow.editTitle'),title),label(t('room.workflow.instruction'),body),list,
            this.button(row.status==='paused_human'?'room.workflow.steer':'room.workflow.editBoard',async()=>{
                if (!title.value.trim() || !body.value.trim()) throw Object.assign(new Error('EMPTY_OVERRIDE'),{code:'EMPTY_OVERRIDE'});
                const edits:HumanBoardEdit[]=[{title:title.value,body:body.value,citations:[],supersedes:choices.filter(c=>c.check.checked).map(c=>c.id)}];
                return this.command(row.status==='paused_human'?{kind:'injectHumanSteerAndResume',invocationId,edits}:
                    {kind:'editBlackboardAndApprove',invocationId,edits,snapshotId:row.reviewSnapshotId ?? '',confirmDigest:view.confirmDigest});
            }));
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
        });
        form.replaceChildren(list,chainButton(t('room.chain.addMember'),()=>{addMember(members,targets);render();}),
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
                snapshotId:row.reviewSnapshotId ?? '',confirmDigest:result.confirmDigest,planRevision:revision})));
    }

    private async snapshot(id:string) {
        const review=await this.api.readSnapshot({...this.scope(),snapshotId:id});
        const consensus=chainElement('details'),diff=chainElement('details'),urgent:HTMLElement[]=[];
        consensus.append(chainElement('summary',t('room.workflow.otherEntries')));
        diff.append(chainElement('summary',t('room.workflow.diff')));
        const names=new Map(review.entries.map(entry=>[entry.entryId,entry.title]));
        for (const kind of ['added','modified','removed','overturned','deadEnds'] as const) {
            const items=review.diff[kind];
            if (items.length) diff.append(chainElement('p',t(`room.workflow.diff.${kind}`,{items:items.map(id=>names.get(id) ?? id).join(', ')})));
        }
        for (const entry of review.entries) {
            const item=this.entry(id,entry,review.citations);
            if (entry.status==='disputed' || entry.kind==='open_question' || entry.status==='invalidated') urgent.push(item);
            else consensus.append(item);
        }
        this.show(...urgent,diff,consensus,this.button('room.workflow.fork',()=>this.fork(id)));
    }

    private entry(snapshotId:string,entry:BlackboardEntry,citations:WorkflowSnapshotReview['citations']) {
        const el=chainElement('article');
        if (entry.status==='disputed' || entry.status==='invalidated') el.append(chainElement('strong',t(`room.workflow.entry.${entry.status}`)));
        if (entry.kind==='open_question') el.append(chainElement('strong',t('room.workflow.entry.openQuestion')));
        el.append(chainElement('h4',entry.title),chainElement('p',entry.body));
        for (const id of entry.citations) {
            const ref=citations.find(c=>c.entryId===id);
            if (!ref) {el.append(chainElement('span',id));continue;}
            const button=chainButton(t('room.workflow.citation',{title:ref.title}),()=>void this.action(async()=>{
                const review=await this.api.readSnapshot({...this.scope(),snapshotId:ref.snapshotId});
                const origin=review.entries.find(item=>item.entryId===id);
                if (origin) {
                    const source=this.entry(ref.snapshotId,origin,[]);
                    this.evidence.replaceChildren(source,chainButton(t('room.workflow.close'),()=>{this.evidence.hidden=true;button.focus();}));
                    this.evidence.hidden=false;this.evidence.setAttribute('aria-label',ref.title);
                    const ranges=entry.citationLines?.filter(r=>r.entryId===id) ?? [];
                    if (ranges.length) {
                        for (const range of ranges) await this.source(source,ref.snapshotId,range.blobSha,range);
                    } else if (origin.provenance.sourceBlobShas?.[0]) await this.source(source,ref.snapshotId,origin.provenance.sourceBlobShas[0]);

                }
            }));
            el.append(button);
        }
        for (const sha of entry.provenance.sourceBlobShas ?? [])
            el.append(this.button('room.workflow.source',()=>this.source(el,snapshotId,sha)));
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
