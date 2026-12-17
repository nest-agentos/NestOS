import {randomUUID,t} from '@nestos/common';
import {createSwarmStatusBadge} from '@nestos/workbench-ui';
import type {RoomWorkflowOperatorPort,WorkflowSessionRef,WorkflowSessionCard} from '@nestos/app-contracts/services';
import {chainButton,chainElement,label} from './chain-elements';
import {displayStatusTone} from './workflow-stages';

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
