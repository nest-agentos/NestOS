import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {createSwarmStatusBadge} from '@nestos/workbench-ui';
import type {RoomWorkflowOperatorPort,WorkflowSessionRef,WorkflowSessionCard} from '@nestos/app-contracts/services';
import {chainButton,chainElement,label} from './chain-plan';
import {displayStatusTone} from './workflow-stages';
import {ViewRefresh} from '../lifecycle/view-refresh';

const log=createModuleLogger('WorkflowSession');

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
            createSwarmStatusBadge(t(`room.workflow.state.${card.status}`), displayStatusTone(card.status)));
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
    const panel=chainElement('details'),root=chainElement('section');
    panel.className='swarm-session-panel';
    panel.append(chainElement('summary',t('room.chain.title')),root);host.append(panel);
    let previous='';
    const active=()=>panel.open && visible() && !document.hidden && !host.closest('[hidden],[inert]');
    const refresh=new ViewRefresh({visible:active,report:()=>{},run:async()=>{
        const operationId=randomUUID(),started=performance.now();
        if (!previous) root.textContent=t('assistant.loading');
        try {
            const {cards}=await api.inspectSession({projectId:'root',operationId,...source});
            if (!active() || !panel.isConnected) return;
            const current=JSON.stringify(cards);
            if (current!==previous) {
                renderSessionCards(root,cards,open);previous=current;
                if (!cards.length) {root.hidden=false;root.textContent=t('room.chain.empty');}
            }
            log.debug('workflow.cards',{operationId,stage:'read',result:'success',durationMs:performance.now()-started});
        } catch (error) {
            if (active() && panel.isConnected) {previous='';root.textContent=t('session.activity.unknown');}
            log.warn('workflow.cards',{operationId,stage:'read',result:'failure',code:'WORKFLOW_CARDS_READ_FAILED',durationMs:performance.now()-started});
            throw error;
        }
    }});
    const stop=observeCards(panel,host,active,refresh);
    return ()=>{stop();void refresh.close();panel.remove();};
}

function observeCards(panel:HTMLDetailsElement,host:HTMLElement,active:()=>boolean,refresh:ViewRefresh) {
    let timer:ReturnType<typeof setInterval>|undefined;
    const sync=()=>{
        clearInterval(timer);
        if (!active()) {refresh.pause();return;}
        refresh.mark('visible',false);
        void refresh.settle();
        timer=setInterval(()=>{if (active()&&!refresh.busy) refresh.mark('poll');},10000);
    };
    const observer=new MutationObserver(sync);
    observer.observe(host,{attributes:true,attributeFilter:['hidden','inert']});
    panel.addEventListener('toggle',sync);
    document.addEventListener('visibilitychange',sync);window.addEventListener('online',sync);
    return ()=>{
        clearInterval(timer);observer.disconnect();panel.removeEventListener('toggle',sync);
        document.removeEventListener('visibilitychange',sync);window.removeEventListener('online',sync);
    };
}
