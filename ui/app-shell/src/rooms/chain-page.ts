import './workflow.css';
import {randomUUID, t} from '@nestos/common';
import {createSwarmEmptyState,createSwarmStatusBadge} from '@nestos/workbench-ui';
import {archiveButton} from '../workbench/archive-button';
import type {ApplicationBackend, RoomChainChange, RoomChainConfirmation, RoomChainPlan, RoomChainRead,
    RoomChainStage, RoomChainSummary, RoomWorkflowConfirmation, WorkflowSessionRef,WorkflowPlaybook,WorkflowRunCursor,WorkflowRunSummary} from '@nestos/app-contracts/services';
import {benchmarkForm} from './workflow-benchmark';
import {submitWorkflowStart} from './workflow-start';
import {roomOperation,roomErrorCode} from './operations';
import {SessionEvidencePicker} from './workflow-session';
import {WorkflowRunPage,type RenderRoom} from './workflow-page';
import {chainButton, chainElement, confirmStageMembers, RoomChainPlanForm} from './chain-plan';
import type {SimpleDiscussion} from './page';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';

type ChainBackend = Required<Pick<ApplicationBackend, 'roomChains' | 'changeRoomChain' | 'listRooms' | 'roomTargets' | 'readRoom'>>
    & Pick<ApplicationBackend, 'discussionGroups'|'roomWorkflows'|'blackboard'>;
type WithScope<T> = T extends unknown ? Omit<T, 'projectId' | 'operationId'> : never;
interface Options {
    projectId: string; chainId?: string; branchId?:string;invocationId?:string;source?:WorkflowSessionRef; backend: ChainBackend;
    changed?():void;openNative?(profile:string,session:string):Promise<void>;
    open(id?: string,branch?:string): Promise<void>; title(value: string): void;
    openRoom?(id:string):Promise<void>;renderRoom?:RenderRoom;
    initial?:Awaited<ReturnType<RoomWorkflowOperatorPort['readBranch']>>;
}

export class RoomChainPage {
    private readonly element = chainElement('section');
    private readonly body = chainElement('div');
    private readonly status = chainElement('p');
    private readonly continueOperations = new Map<number, string>();
    private readonly archiveOperations = new Map<string, string>();
    private workflow?:WorkflowRunPage;
    private legacyOnly=false;
    private benchmarkOpen=false;
    private materials?:SessionEvidencePicker;
    private playbook?:WorkflowPlaybook;
    private form?: RoomChainPlanForm;
    private draft?: {id: string; operationId: string; plan: RoomChainPlan; confirmation: RoomChainConfirmation};
    private timer?: ReturnType<typeof setTimeout>;
    private observer?: MutationObserver;
    private running = false;
    private refreshPending = false;
    private background?:Promise<void>;
    private visible = true;
    private disposed = false;
    private showArchived = false;
    private view?: string;
    private simple?:SimpleDiscussion;

    constructor(private readonly options: Options) {
        if (options.chainId && options.branchId && options.backend.roomWorkflows) {
            this.workflow=new WorkflowRunPage(options.backend.roomWorkflows,options.projectId,options.chainId,options.branchId,
                ()=>options.backend.roomTargets(options.projectId),options.title,work=>this.action(work),active=>this.schedule(active),branch=>options.open(options.chainId,branch),
                options.invocationId,roomId=>options.backend.readRoom({projectId:options.projectId,roomId,operationId:randomUUID()}),options.openNative,options.changed,
                options.renderRoom,options.initial,options.backend.blackboard);
        }
        this.element.className = 'room-chain-page';
        this.status.className = 'swarm-status-banner';
        this.status.setAttribute('role', 'status');
        this.body.className = 'swarm-page-body';
        const heading = chainElement('h2', t('room.chain.title'));
        heading.className = 'swarm-page-title';
        this.element.append(heading, this.status, this.body);
    }
    async mount(panel: HTMLElement): Promise<void> {
        panel.replaceChildren(this.element);
        await this.activate();
        if (this.disposed || !this.options.chainId) return;
        this.observer = new MutationObserver(this.observe);
        this.observer.observe(panel, {attributes: true, attributeFilter: ['hidden']});
        document.addEventListener('visibilitychange', this.observe);
        window.addEventListener('online', this.observe);
    }
    async activate(): Promise<void> {
        if (this.disposed || !this.visible || this.form || this.benchmarkOpen || this.running || this.simple) return;
        clearTimeout(this.timer);
        this.background=this.action(async () => {
            if (this.workflow) {
                if (this.workflow.element.parentElement!==this.body) this.body.replaceChildren(this.workflow.element);
                try {await this.workflow.refresh();}
                catch (error) {this.schedule(true,5000);throw error;}
                return;
            }
            if (!this.options.chainId && this.options.backend.roomWorkflows) {
                await this.loadIndex(this.options.backend.roomWorkflows);
                return;
            }
            const result = this.options.chainId
                ? await this.read({kind:'read',id:this.options.chainId}) : await this.read({kind:'list'});
            if (this.disposed) return;
            if (result.kind === 'read') this.renderRun(result.run);
            if (result.kind === 'list') this.renderList(result.runs);
        });
        try {await this.background;} finally {this.background=undefined;}
    }
    private async loadIndex(api:NonNullable<ChainBackend['roomWorkflows']>):Promise<void> {
        this.legacyOnly=false;
        try {
            const archived=this.showArchived,scope=this.scope();
            const page=await roomOperation('room.read','workflow-index',scope.operationId,
                ()=>api.listRuns({...scope,includeLegacy:!archived,archived}));
            if (this.disposed || archived!==this.showArchived) return;
            if (archived) {
                this.renderList([], page);
                return;
            }
            if (page.legacyRuns || page.legacyErrorCode) {
                this.renderList(page.legacyRuns ?? [],page);
                if (page.legacyErrorCode) this.status.textContent=t('room.chain.error',{code:page.legacyErrorCode});
                return;
            }
            const legacy=await this.read({kind:'list'});
            if (!this.disposed && legacy.kind==='list') this.renderList(legacy.runs,page);
        } catch (error) {
            const failure=error as {code?:string;message?:string};
            if (failure.code!=='NOT_FOUND' && !(failure.code==='UNAVAILABLE' && failure.message?.includes('Workflow service unavailable'))) throw error;
            this.legacyOnly=true;
            const legacy=await this.read({kind:'list'});
            if (!this.disposed && legacy.kind==='list') this.renderList(legacy.runs);
        }
    }
    private schedule(active:boolean, delay=2500):void {
        clearTimeout(this.timer);
        if (active && this.visible && !this.disposed && !document.hidden && !this.element.closest('[hidden]'))
            this.timer=setTimeout(()=>this.invalidate(),delay);
    }
    setVisible(visible: boolean): void {
        this.visible = visible;
        this.workflow?.setVisible(visible);
        this.observe();
    }
    private readonly observe = (): void => {
        clearTimeout(this.timer);
        this.invalidate();
    };
    invalidate(): void {
        if (this.disposed || !this.visible || document.hidden || this.element.closest('[hidden]')) return;
        if (this.running) this.refreshPending = true;
        else void this.activate();
    }
    canAutoClose(): boolean {
        return !(this.running && !this.background) && !this.draft && !this.continueOperations.size
            && !this.archiveOperations.size && !this.simple?.hasPendingInput() && this.workflow?.canAutoClose() !== false;
    }
    async destroy(): Promise<void> {
        this.disposed = true; clearTimeout(this.timer); this.observer?.disconnect();

        document.removeEventListener('visibilitychange', this.observe);
        window.removeEventListener('online',this.observe);
        this.simple?.destroy();
        await this.workflow?.destroy();
        this.element.remove();
    }
    private async openSimple() {
        const {SimpleDiscussion}=await import('./page');
        const {backend,projectId,source,openRoom}=this.options;
        if (!backend.roomWorkflows || !source || !openRoom || this.disposed) return;
        const picker=new SessionEvidencePicker(backend.roomWorkflows,source,work=>this.action(work));
        const simple=new SimpleDiscussion(backend.roomWorkflows,backend,projectId,openRoom,
            ()=>({...source,keys:[...picker.selected.keys()]}));
        this.simple=simple;
        await Promise.all([picker.load(),simple.mount()]);
        if (!this.disposed) {
            const back = chainElement('div'); back.className = 'swarm-toolbar';
            back.append(chainButton(t('room.list'),()=>this.backToList(),'ghost'));
            this.body.replaceChildren(back,picker.element,simple.element);
        }
    }
    private read(request: WithScope<RoomChainRead>) {
        return this.options.backend.roomChains({...request, projectId: this.options.projectId, operationId: randomUUID()});
    }
    private change(request: WithScope<RoomChainChange>, operationId: string) {
        return this.options.backend.changeRoomChain({...request, projectId: this.options.projectId, operationId});
    }
    private scope() {return {projectId:this.options.projectId,operationId:randomUUID()};}
    private archiveControl(api:RoomWorkflowOperatorPort,run:WorkflowRunSummary,row:HTMLElement) {
        const archived=run.archivedAt!==undefined || this.showArchived;
        const kind=archived?'unarchive':'archive';
        const {runId,branchId}=run;
        const key=JSON.stringify([runId,branchId,kind]);
        return archiveButton(archived,()=>this.action(async()=>{
            const operationId=this.archiveOperations.get(key) ?? randomUUID();
            this.archiveOperations.set(key,operationId);
            try {
                await roomOperation('room.change',kind,operationId,
                    ()=>api.change({projectId:this.options.projectId,operationId,runId,branchId,kind}));
            } catch (error) {
                if ((error as {outcome?:string})?.outcome!=='unknown') this.archiveOperations.delete(key);
                throw error;
            }
            this.archiveOperations.delete(key);
            row.remove();
            this.options.changed?.();
            this.invalidate();
        }));
    }
    private workflowRows(list:HTMLElement,page:{runs:WorkflowRunSummary[];next?:WorkflowRunCursor}) {
        const api=this.options.backend.roomWorkflows;
        for (const run of page.runs) {
            const row=chainElement('li'); row.className='swarm-run-row';
            const openBtn=chainButton(run.title,()=>void this.action(()=>this.options.open(run.runId,run.branchId)),'ghost');
            openBtn.classList.add('swarm-run-row__title');
            row.append(openBtn);
            if (run.status==='partial_completed') row.append(createSwarmStatusBadge(t('room.workflow.state.partial_completed'),'warning'));
            if (api) row.append(this.archiveControl(api,run,row));
            list.append(row);
        }
        if (!page.next) return;
        const more=chainButton(t('room.chain.more'),()=>void this.action(async()=>{
            const next=await this.options.backend.roomWorkflows!.listRuns({...this.scope(),after:page.next,archived:this.showArchived});
            more.remove();this.workflowRows(list,next);
        }),'ghost');
        list.append(more);
    }
    private renderList(runs: RoomChainSummary[],current?:{runs:WorkflowRunSummary[];next?:WorkflowRunCursor}): void {

        const list = chainElement('ul'); list.className = 'swarm-run-list';
        if (current) this.workflowRows(list,current);
        for (const run of runs) {
            const row = chainElement('li'); row.className = 'swarm-run-row';
            const completed = run.stages.filter(stage => stage.status === 'completed').length;
            const openBtn = chainButton(`${run.title} · ${completed}/${run.stages.length}`, () => {
                void this.action(() => this.options.open(run.id));
            }, 'ghost');
            openBtn.classList.add('swarm-run-row__title');
            row.append(openBtn);
            list.append(row);
        }
        const toolbar = chainElement('div'); toolbar.className = 'swarm-toolbar';
        const start = chainButton(t('room.chain.new'), () => void this.action(async () => {
            const api=this.options.backend.roomWorkflows,source=this.options.source;
            const picker=(!this.legacyOnly && api && source) ? new SessionEvidencePicker(api,source,work=>this.action(work)):undefined;
            const [form]=await Promise.all([RoomChainPlanForm.open(this.options.backend,this.options.projectId,plan=>void this.review(plan),!!api && !this.legacyOnly),picker?.load()]);
            this.form=form;this.materials=picker;
            if (picker) {
                form.element.prepend(picker.element);
                picker.element.addEventListener('change',()=>form.requireInput(!picker.selected.size));
            }
            if (!this.disposed) {
                const nav = chainElement('div'); nav.className = 'swarm-toolbar';
                nav.append(chainButton(t('room.chain.title'), () => this.backToList(), 'ghost'));
                this.body.replaceChildren(nav, this.form.element);
            }
        }), 'primary');
        toolbar.append(start);
        if (this.options.source && this.options.openRoom && this.options.backend.roomWorkflows)
            toolbar.append(chainButton(t('room.new'),()=>void this.action(()=>this.openSimple()),'secondary'));
        const api=this.options.backend.roomWorkflows;
        if (api && !this.legacyOnly) {
            const archivedBtn = chainElement('button');
            archivedBtn.type = 'button';
            archivedBtn.className = 'workbench-tags-drawer__archived-toggle';
            archivedBtn.dataset.action = 'toggle-archived';
            archivedBtn.textContent = t('workbench.tags.showArchived');
            archivedBtn.classList.toggle('is-active', this.showArchived);
            archivedBtn.setAttribute('aria-pressed', String(this.showArchived));
            archivedBtn.onclick = () => { this.showArchived = !this.showArchived; this.invalidate(); };
            toolbar.append(archivedBtn);
        }
        if (api && !this.legacyOnly && this.options.projectId==='root') {
            toolbar.append(chainButton(t('room.benchmark.title'),()=>void this.action(async()=>{
                const form=await benchmarkForm(api,()=>this.options.backend.roomTargets('root'),this.options.source,work=>this.action(work),async(id,branch)=>{this.options.changed?.();await this.options.open(id,branch);});
                if (this.disposed) return;
                this.benchmarkOpen=true;
                const nav = chainElement('div'); nav.className = 'swarm-toolbar';
                nav.append(chainButton(t('room.chain.title'),()=>this.backToList(),'ghost'));
                this.body.replaceChildren(nav,form);
            }), 'ghost'));
        }
        this.body.replaceChildren(toolbar, list.childElementCount ? list : createSwarmEmptyState({title: t('room.chain.empty')}));
    }
    private sessionSelection() {
        return this.materials?{sessionSource:{...this.materials.source,keys:[...this.materials.selected.keys()]}}:{};
    }
    private review(plan: RoomChainPlan): Promise<void> {
        return this.action(async () => {
            if (this.options.backend.roomWorkflows && !this.legacyOnly) {
                const playbook:WorkflowPlaybook={title:plan.title,stages:plan.stages,policy:{...this.form!.policy}};
                const result=await this.options.backend.roomWorkflows.preview({...this.scope(),playbook,initialInput:plan.input.trim()?plan.input:undefined,evidenceEntryIds:[],...this.sessionSelection()});
                if (this.disposed) return;
                this.playbook=playbook;
                const stages=this.confirmedStages(result);
                this.draft={id:randomUUID(),operationId:randomUUID(),plan,confirmation:{digest:result.confirmDigest,stages}};
                this.renderConfirmation();
                return;
            }
            const result = await this.read({kind: 'preview', plan});
            if (this.disposed || result.kind !== 'preview') return;
            this.draft = {id: randomUUID(), operationId: randomUUID(), plan, confirmation: result.confirmation};
            this.renderConfirmation();
        });
    }
    private confirmedStages(result:RoomWorkflowConfirmation):RoomChainConfirmation['stages'] {
        return result.resolvedPlan.nodes.map(node=>{
            if (node.executor.nodeKind!=='swarm_room') throw new Error('UNSUPPORTED_EXECUTOR');
            const settings=node.executor.settings;
            const targets=settings.members.map(member=>{
                const target=this.form?.targets.find(t=>t.kind===member.target.kind && t.id===member.target.id);
                const model=target?.models?.find(m=>m.id===member.modelId);
                return {name:target?.name ?? member.target.id,model:model?.label ?? member.modelId ?? ''};
            });
            return {title:settings.title,settings,checkpoint:!!node.checkpointBeforeStart,targets};
        });
    }
    private renderConfirmation(): void {
        const draft = this.draft!, form = this.form!;
        const submit = chainButton(t('room.chain.confirm'), () => void this.action(async () => {
            if (this.playbook && this.options.backend.roomWorkflows) {
                const run=await submitWorkflowStart(this.options.backend.roomWorkflows,{...this.scope(),operationId:draft.operationId,kind:'start',
                    runId:draft.id,branchId:draft.id,playbook:this.playbook,initialInput:draft.plan.input.trim()?draft.plan.input:undefined,evidenceEntryIds:[],...this.sessionSelection(),confirmDigest:draft.confirmation.digest});
                draft.id=run.runId;draft.operationId=run.operationId;
                if (!this.disposed) {this.options.changed?.();await this.options.open(run.runId,run.branchId);this.backToList();}
                return;
            }
            const run = await this.change({kind: 'start', id: draft.id, plan: draft.plan, digest: draft.confirmation.digest}, draft.operationId);
            if (!this.disposed) {
                await this.options.open(run.id);
                this.backToList();
            }
        }), 'primary');
        const begin = () => {
            if (submit.disabled) return false;
            submit.disabled = true;
            return true;
        };
        const previous = chainButton(t('room.chain.edit'), () => {this.body.replaceChildren(form.element);}, 'ghost');
        const policy=this.playbook?.policy;
        const summary = chainElement('div'); summary.className = 'swarm-confirm-summary';
        if (policy) {
            summary.append(
                chainElement('p',t('room.workflow.limits',{tokens:policy.rootTokenBudget,hours:policy.wallClockTimeoutMs/3600000,minutes:policy.approvalTimeoutMs/60000})),
                chainElement('p',t('room.workflow.policySummary',{depth:policy.maxDepth,concurrency:policy.maxConcurrency})),
            );
        }
        const selectedMaterials = [...this.materials?.selected.values() ?? []];
        if (selectedMaterials.length) {
            const chips = chainElement('div'); chips.className = 'swarm-material-chips';
            for (const name of selectedMaterials) {
                const chip = chainElement('p', name); chip.className = 'swarm-material-chip';
                chips.append(chip);
            }
            summary.append(chips);
        }
        const actions = chainElement('div'); actions.className = 'swarm-form-footer';
        actions.append(previous, submit);
        const heading = chainElement('h3', t('room.chain.members')); heading.className = 'swarm-section-title';
        this.body.replaceChildren(heading, ...(summary.childElementCount ? [summary] : []),
            ...confirmStageMembers(draft.plan, draft.confirmation, form.targets, plan => void this.review(plan), begin), actions);
    }
    private backToList(): void {
        this.simple?.destroy();this.simple=undefined;
        this.benchmarkOpen=false;this.form = undefined;this.materials=undefined;
        this.draft = undefined;this.playbook=undefined;
        this.body.replaceChildren();
        queueMicrotask(() => this.invalidate());
    }
    private renderRun(run: RoomChainSummary): void {
        this.options.title(run.title);
        this.schedule(run.admitted && run.stages.some(stage => stage.status === 'running' || stage.status === 'pending')
            && !run.stages.some(stage => stage.status === 'blocked' || stage.status === 'waiting'));
        const view = JSON.stringify(run);
        if (this.view === view) return;
        this.view = view;
        const list = chainElement('ol');
        list.append(...run.stages.map((stage, index) => this.stage(run.id, stage, index)));
        this.body.replaceChildren(chainElement('h3', run.title), chainButton(t('room.chain.title'), () => void this.action(() => this.options.open())),
            chainButton(t('room.chain.refresh'), () => this.invalidate()), this.artifact(run.id), list);
        if (!run.admitted) this.body.append(chainButton(t('room.chain.continue'), () => void this.continue(run.id, 0)));
    }
    private stage(id: string, stage: RoomChainStage, index: number): HTMLLIElement {
        const row = chainElement('li'), details = chainElement('details');
        details.append(chainElement('summary', `${stage.title} · ${t(`room.chain.status.${stage.status}`)}`));
        if (stage.errorCode) details.append(chainElement('p', t('room.chain.error', {code: stage.errorCode})));
        if (stage.roomId) details.append(this.transcript(stage.roomId));
        if (stage.board) details.append(this.artifact(id, index));
        if (stage.status === 'waiting') row.append(chainButton(t('room.chain.continue'), () => void this.continue(id, index)));
        row.prepend(details);
        return row;
    }
    private continue(id: string, stage: number): Promise<void> {
        return this.action(async () => {
            const operationId = this.continueOperations.get(stage) ?? randomUUID();
            this.continueOperations.set(stage, operationId);
            const run = await roomOperation('room.change','continue',operationId,
                ()=>this.change({kind: 'continue', id, stage}, operationId));
            this.continueOperations.delete(stage);
            if (this.disposed) return;
            this.renderRun(run);
            this.schedule(true,750);
        });
    }
    private artifact(id: string, stage?: number): HTMLElement {
        const area = chainElement('div'), content = chainElement('pre');
        const read = (offset?: number) => void this.action(async () => {
            const result = await this.read({kind: 'artifact', id, stage, offset});
            if (result.kind !== 'artifact') return;
            content.textContent += result.text;
            area.replaceChildren(content);
            if (result.nextOffset !== undefined)
                area.append(chainButton(t('room.chain.more'), () => read(result.nextOffset)));
        });
        area.append(chainButton(t(stage === undefined ? 'room.chain.input' : 'room.chain.board'), () => read()));
        return area;
    }
    private transcript(roomId: string): HTMLElement {
        const area = chainElement('div');
        area.append(chainButton(t('room.chain.transcript'), () => void this.action(async () => {
            const room = await this.options.backend.readRoom({projectId: this.options.projectId, roomId, operationId: randomUUID()});
            const messages = chainElement('ol');
            for (const message of room.messages) {
                const line = chainElement('li');
                line.append(chainElement('strong', message.speaker), chainElement('pre', message.text));
                messages.append(line);
            }
            area.replaceChildren(messages);
        })));
        return area;
    }
    private async action(work: () => Promise<unknown>): Promise<void> {
        if (this.running && this.background) await this.background;
        if (this.running || this.disposed) return;
        this.running = true; this.element.setAttribute('aria-busy', 'true');
        this.status.textContent = '';
        try {await work();}
        catch (error) {
            const code=roomErrorCode(error,'ROOM_CHAIN_FAILED');
            this.status.textContent = code==='CONFIRM_DIGEST_DRIFT' || code === 'ROOM_CHAIN_CONFIRMATION_CHANGED' || code === 'ROOM_CHAIN_GROUP_CHANGED'
                ? t('room.chain.changed') : t('room.chain.error', {code});
        } finally {
            this.running = false; this.element.removeAttribute('aria-busy');
            if (this.refreshPending) this.schedule(true,0);
            this.refreshPending = false;
        }
    }
}
