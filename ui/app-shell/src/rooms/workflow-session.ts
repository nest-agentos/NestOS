import {randomUUID,t} from '@nestos/common';
import {createSwarmStatusBadge, type SwarmTone} from '@nestos/workbench-ui';
import type {RoomWorkflowOperatorPort,WorkflowSessionRef,WorkflowSessionCard} from '@nestos/app-contracts/services';
import {chainButton,chainElement,label} from './chain-plan';

const cardTone = (status: WorkflowSessionCard['status']): SwarmTone =>
    status === 'completed' ? 'success' : status === 'blocked' ? 'danger'
    : status === 'waiting_approval' || status === 'paused_human' || status === 'paused_auth' ? 'warning'
    : status === 'running' || status === 'queued' ? 'info' : 'neutral';

export class SessionEvidencePicker {
    readonly element=chainElement('fieldset');
    readonly selected=new Map<string,string>();
    constructor(private readonly api:RoomWorkflowOperatorPort,readonly source:WorkflowSessionRef,
        private readonly act:(work:()=>Promise<unknown>)=>Promise<void>) {
        this.element.className='swarm-stage-card swarm-materials-picker';
        this.element.append(chainElement('legend',t('room.workflow.materials')));
    }
    async load(after?:string) {
        const page=await this.api.inspectSession({operationId:randomUUID(),projectId:'root',...this.source,materials:true,after});
        for (const item of page.options) {
            const check=chainElement('input');check.type='checkbox';
            const title=t(`room.workflow.material.${item.kind}`)+' · '+item.label;
            check.onchange=()=>{if (check.checked) this.selected.set(item.key,title);else this.selected.delete(item.key);};
            const row=label(title,check); row.className='swarm-checkbox-field';
            this.element.append(row);
        }
        if (page.next) {
            const more=chainButton(t('room.chain.more'),()=>void this.act(async()=>{await this.load(page.next);more.remove();}),'ghost');
            this.element.append(more);
        }
    }
}

export function renderSessionCards(host:HTMLElement,cards:WorkflowSessionCard[],open:(run:string,branch:string)=>void) {
    host.className='swarm-session-cards';
    host.replaceChildren(...cards.map(card=>{
        const row=chainElement('article'); row.className='swarm-session-card';
        const head=chainElement('div'); head.className='swarm-session-card__head';
        head.append(chainButton(card.title,()=>open(card.runId,card.branchId),'ghost'),
            createSwarmStatusBadge(t(`room.workflow.state.${card.status}`), cardTone(card.status)));
        row.append(head);
        if (card.summary) {
            const summary=chainElement('p',card.summary); summary.className='swarm-session-card__summary';
            row.append(summary);
        }
        return row;
    }));
    host.hidden=!cards.length;
}

export function mountSessionRunCards(host:HTMLElement,api:RoomWorkflowOperatorPort,source:WorkflowSessionRef,
    open:(run:string,branch:string)=>void,visible:()=>boolean) {
    const root=chainElement('section');root.hidden=true;host.append(root);
    let closed=false,reading=false,previous='';
    const refresh=async()=>{
        if (closed || reading || document.hidden || !visible() || host.closest('[hidden]')) return;
        reading=true;
        try {
            const {cards}=await api.inspectSession({projectId:'root',operationId:randomUUID(),...source});
            const current=JSON.stringify(cards);
            if (!closed && current!==previous) {renderSessionCards(root,cards,open);previous=current;}
        } catch {root.replaceChildren();root.hidden=true;previous='';}
        finally {reading=false;}
    };
    const timer=setInterval(()=>void refresh(),10000),observer=new MutationObserver(()=>void refresh());
    observer.observe(host,{attributes:true,attributeFilter:['hidden']});
    document.addEventListener('visibilitychange',refresh);window.addEventListener('online',refresh);
    void refresh();
    return ()=>{closed=true;clearInterval(timer);observer.disconnect();document.removeEventListener('visibilitychange',refresh);
        window.removeEventListener('online',refresh);root.remove();};
}
