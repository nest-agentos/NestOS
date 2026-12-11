import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomScope, RoomView} from '@nestos/app-contracts/services';
import {RoomPage as RoomViewPage} from '@nestos/llm-ui/rooms';
import '@nestos/llm-ui/style.css';
import '@nestos/llm-ui/rooms.css';
import '@nestos/mdxeditor/style.css';
import {presentChatMention} from '@nestos/llm-ui-adapter/independent';
import {roomPresentation} from './presentation';
import {mergeDiscussionTemplates} from './catalog';
import {DiscussionControls,type DiscussionNavigation} from './workflow-discussion';
import {chainButton,chainElement,RoomChainPlanForm} from './chain-plan';
import type {RoomChainPlan,RoomWorkflowCommand,RoomWorkflowOperatorPort,WorkflowSessionSelection} from '@nestos/app-contracts/services';

export type RoomBackend = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets' | 'roomMentions' | 'previewRoomReferences' | 'readRoom' | 'changeRoom'>>
    & Pick<ApplicationBackend, 'discussionGroups'>;
const log = createModuleLogger('workbench-room');

export interface PageOptions {
    backend: RoomBackend;
    projectId: string;
    roomId?: string;
    initial?:RoomView;
    workflow?:RoomWorkflowOperatorPort;
    navigation?:DiscussionNavigation;
    readOnly?:boolean;
    open(id: string): Promise<void>;
    openNative(profileId: string, sessionId: string): Promise<void>;
    changed(room: RoomView): void;
    observeUpdates?(roomId:string,listener:()=>void):()=>void;
}

export class RoomPage extends RoomViewPage {
    private readonly container=chainElement('div');
    private readonly content=chainElement('div');
    private readonly structured=chainElement('details');
    private readonly controls?:DiscussionControls;
    private simple?:SimpleDiscussion;
    constructor(private readonly host:PageOptions) {
        const {backend,projectId,roomId,initial,workflow,navigation,readOnly,observeUpdates,...options}=host;
        const scope = (operationId = randomUUID()): RoomScope => ({projectId, roomId: roomId!, operationId});
        const presentation = roomPresentation(), defaults = presentation.templates ?? [];
        let first=initial;
        super({...options, roomId, presentation,
            targets: async () => {
                const targets = readRoomData('targets', randomUUID(), () => backend.roomTargets(projectId));
                if (roomId || !backend.discussionGroups) return targets;
                const operationId = randomUUID();
                const [resolved, catalog] = await Promise.all([targets, readRoomData('discussion-groups', operationId,
                    () => backend.discussionGroups!({kind: 'catalog', operationId}))]);
                if (catalog.kind === 'catalog') presentation.templates = mergeDiscussionTemplates(defaults, catalog.entries);
                return resolved;
            },
            read: async (operationId,candidateId,branchId)=>{
                const room=first ?? await readRoomData('detail',operationId,()=>backend.readRoom({
                    ...scope(operationId),...(candidateId?{roomId:candidateId}:{}),...(branchId?{branchId}:{}),
                }));
                first=undefined;
                return this.present(room,!!branchId);
            },
            observeUpdates:roomId && observeUpdates ? listener=>observeUpdates(roomId,listener) : undefined,
            change: async (action,operationId,id)=>this.present(await backend.changeRoom({...action,projectId,roomId:id,operationId})),
            mentions: async query => {
                const candidates = await backend.roomMentions({...scope(), query});
                return [...candidates.map(presentChatMention), ...(!query ? referenceHints() : [])];
            },
            preview: text => backend.previewRoomReferences({...scope(), text}),
        });
        this.container.className='room-with-workflow';
        this.structured.className='room-structured-board';
        this.structured.hidden=true;
        this.content.className='room-with-workflow__content';
        if (workflow && navigation && roomId) this.controls=new DiscussionControls(workflow,backend,projectId,navigation,()=>this.invalidate());
        this.container.append(...(this.controls?[this.controls.element]:[]),this.content);
    }

    async mount(panel:HTMLElement) {
        panel.replaceChildren(this.container);
        const {navigation,workflow,roomId,backend,projectId}=this.host;
        if (!roomId && workflow && navigation) {
            this.simple=new SimpleDiscussion(workflow,backend,projectId,room=>navigation.openRoom(room));
            const shell = chainElement('div'); shell.className = 'swarm-create-shell';
            const modeBar = chainElement('div'); modeBar.className = 'swarm-create-shell__modes';
            const custom=chainButton(t('room.customDiscussion'),()=>{this.simple?.destroy();this.simple=undefined;void super.mount(this.content);},'ghost');
            const advanced=chainButton(t('room.chain.new'),()=>void navigation.openAdvanced(),'secondary');
            modeBar.append(custom, advanced);
            shell.append(this.simple.element, modeBar);
            this.content.replaceChildren(shell);
            await this.simple.mount();
            return;
        }
        await super.mount(this.content);
        this.content.querySelector('.room__aside')?.append(this.structured);
    }
    async activate() {
        if (this.simple) return;
        return super.activate();
    }
    override canAutoClose(): boolean {return super.canAutoClose() && !this.controls?.hasPendingInput();}
    async destroy() {
        this.simple?.destroy();
        this.container.remove();
        await super.destroy();
    }
    private present(room:RoomView,branch=false) {
        if (!branch) {
            this.container.toggleAttribute('data-room-readonly',this.host.readOnly===true || !!room.workflow?.snapshotId);
            this.controls?.update(room);
            this.updateStructured(room);
        }
        return room;
    }
    private updateStructured(room:RoomView) {
        const entries=room.structuredBoard ?? [];
        this.structured.hidden=!entries.length;
        if (!entries.length) return;
        const list=chainElement('div'); list.className='swarm-structured-list';
        const sorted=[...entries].sort((a,b)=>Number(b.status==='disputed')-Number(a.status==='disputed'));
        for (const entry of sorted) {
            const article=chainElement('article'); article.className='swarm-board-entry';
            if (entry.status==='disputed') article.dataset.tone='danger';
            const kind=t(`room.workflow.kind.${entry.kind}`);
            const text=chainElement('p',entry.body);
            const head=chainElement('div'); head.className='swarm-board-entry__head';
            head.append(chainElement('h4',entry.title),chainElement('small',kind));
            article.append(head,text);
            if (entry.truncated && room.workflow && this.host.workflow) article.append(this.fullEntry(room,entry.entryId,text));
            list.append(article);
        }
        this.structured.replaceChildren(chainElement('summary',t('room.workflow.structuredBoard')),list);
    }
    private fullEntry(room:RoomView,entryId:string,body:HTMLElement) {
        const button=chainButton(t('room.workflow.readFullEntry'),()=>void this.host.workflow!.readEntries({
            operationId:randomUUID(),projectId:this.host.projectId,invocationId:room.workflow!.invocationId,query:{kind:'read_entries',entryIds:[entryId]},
        }).then(([row])=>{if (row) {body.textContent=row.invalidation?.warning ?? row.entry.body;button.remove();}},
        error=>{button.title=t('room.chain.error',{code:(error as {code?:string}).code ?? 'ROOM_FAILED'});}));
        return button;
    }
}

export class SimpleDiscussion {
    readonly element=chainElement('section');
    private readonly status=chainElement('p');
    private pending?:{key:string;command:Extract<RoomWorkflowCommand,{kind:'start'}>};
    private busy=false;
    private closed=false;
    constructor(private api:RoomWorkflowOperatorPort,private backend:Pick<RoomBackend,'listRooms'|'roomTargets'|'discussionGroups'>,private projectId:string,
        private open:(roomId:string)=>Promise<void>,private selection?:()=>WorkflowSessionSelection|undefined) {
        this.element.className='room-chain-page room-discussion-create';
        this.status.setAttribute('role','status');
    }
    async mount() {
        const form=await RoomChainPlanForm.open(this.backend,this.projectId,(plan,budget)=>void this.start(plan,budget),false,'discussion');
        if (!this.closed) this.element.replaceChildren(form.element,this.status);
    }
    destroy(){this.closed=true;}
    private async start(plan:RoomChainPlan,rootTokenBudget=32000) {
        if (this.busy || this.closed) return;
        this.busy=true;this.status.textContent='';
        const operationId=this.pending?.command.operationId ?? randomUUID(),started=performance.now();
        let stage='preview';
        const metadata=()=>({operationId,stage,projectId:this.projectId,durationMs:Math.round(performance.now()-started)});
        try {
            const source=this.selection?.(),key=JSON.stringify([plan,source,rootTokenBudget]);
            if (this.pending && this.pending.key!==key) throw Object.assign(Error('ROOM_CONFIRM_PENDING'),{code:'ROOM_CONFIRM_PENDING'});
            if (!this.pending) this.pending={key,command:await this.preview(plan,rootTokenBudget,operationId,source)};
            if (this.closed) return;
            stage='start';
            const receipt=await this.api.change(this.pending.command);
            log.info('room.discussionStart',{...metadata(),runId:receipt.runId,result:'success'});
            stage='open';
            if (!this.closed) await this.open(receipt.runId);
            this.pending=undefined;
        } catch(error) {
            const failure=error as {code?:string;outcome?:string;details?:{workflowCode?:string}};
            const raw=failure.details?.workflowCode ?? failure.code;
            const code=typeof raw==='string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'ROOM_FAILED';
            log.warn('room.discussionStart',{...metadata(),runId:this.pending?.command.runId,result:'failure',code});
            this.status.textContent=t('room.chain.error',{code});
            if (stage!=='open' && code!=='ROOM_CONFIRM_PENDING' && failure.outcome!=='unknown') this.pending=undefined;
        } finally {this.busy=false;}
    }
    private async preview(plan:RoomChainPlan,rootTokenBudget:number,operationId:string,source?:WorkflowSessionSelection):Promise<Extract<RoomWorkflowCommand,{kind:'start'}>> {
        const input={projectId:this.projectId,operationId,initialInput:plan.input,
            evidenceEntryIds:[],...(source?{sessionSource:source}:{}),playbook:{title:plan.title,lifecycleMode:'interactive' as const,
                stages:plan.stages,policy:{maxDepth:1,maxConcurrency:1,rootTokenBudget,
                    wallClockTimeoutMs:86400000,approvalTimeoutMs:3600000}}};
        const preview=await this.api.preview(input);
        const id=randomUUID();
        return {...input,kind:'start',runId:id,branchId:id,confirmDigest:preview.confirmDigest};
    }
}

async function readRoomData<T>(stage: 'targets' | 'detail' | 'discussion-groups', operationId: string, read: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
        const data = await read();
        log.debug('room.read', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        return data;
    } catch (error) {
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'ROOM_READ_FAILED';
        log.warn('room.read', {operationId, stage, result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

function referenceHints() {
    return (['file', 'session', 'artifact'] as const).map(kind => ({
        id: kind, label: t(`room.mention.${kind}`), insertText: '@' + kind + ':',
    }));
}
