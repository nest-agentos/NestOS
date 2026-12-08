import {ACTION_ICONS,randomUUID,t} from '@nestos/common';
import {roomRoute,workflowRoot,workflowChildren,type WorkflowFamilyItem} from '@nestos/app-contracts';
import type {RoomWorkflowOperatorPort,WorkflowRunCursor,WorkflowRunFilter} from '@nestos/app-contracts/services';
import {createNavigationRow,navigationTimeDetails} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {chainButton,chainElement} from './chain-plan';

/** The summary read is paged. Only an explicit disclosure reads the branch cut. */
export class WorkflowFamilyList {
    readonly element=chainElement('section');
    private readonly rows=chainElement('div');
    private readonly filter=chainElement('select');
    private generation=0;
    private project?:string;
    constructor(private api:RoomWorkflowOperatorPort,private open:(path:string)=>Promise<unknown>,private report:(error:unknown)=>void) {
        this.element.className='workbench-workflow-families';
        this.filter.setAttribute('aria-label',t('room.workflow.runFilter'));
        const statuses=['running','waiting_approval','completed'] as const;
        this.filter.append(new Option(t('room.workflow.runFilter.all'),''),...statuses.map(id=>new Option(t(`room.workflow.state.${id}`),id)));
        this.filter.onchange=()=>this.invalidate();
        this.element.append(this.filter,this.rows);
    }
    show(project?:string) {
        if(project===this.project) return;
        this.project=project;const version=++this.generation;
        this.rows.replaceChildren();this.element.hidden=!project;
        if(project) void this.page(project,version).catch(this.report);
    }
    invalidate(project?:string) {
        if (!this.project || project && this.project!==project) return;
        void this.reload(this.project).catch(this.report);
    }
    private async reload(project:string) {
        const version=++this.generation;
        await this.page(project,version);
    }
    private async page(project:string,version:number,after?:WorkflowRunCursor) {
        const status=(this.filter.value || undefined) as WorkflowRunFilter|undefined;
        const result=await this.api.listRuns({projectId:project,operationId:randomUUID(),rootsOnly:true,after,status});
        if(this.generation!==version) return;
        if (!after) this.rows.replaceChildren();
        else this.rows.querySelector('[data-workflow-more]')?.remove();
        for(const item of result.runs) this.rows.append(this.row(project,workflowRoot(project,item)));
        if(result.next) {
            const more=chainButton(t('room.chain.more'),()=>{more.disabled=true;void this.page(project,version,result.next).catch(e=>{more.disabled=false;this.report(e);});});
            more.dataset.workflowMore='';this.rows.append(more);
        }
    }
    private row(project:string,item:WorkflowFamilyItem) {
        const area=chainElement('div'),children=chainElement('div'),title=chainButton([item.title,item.progress].filter(Boolean).join(' · '),()=>void this.open(item.path).catch(this.report));
        children.className='workbench-tag-family__children';children.hidden=true;
        const disclosure=item.hasChildren?chainButton('',()=>void this.toggle(project,item,disclosure!,children).catch(this.report)):undefined;
        disclosure?.setAttribute('aria-label',t('room.workflow.children'));disclosure?.setAttribute('aria-expanded','false');
        const details=navigationTimeDetails({createdAt:item.at||undefined},nestOSVFSPresentation);
        const {row}=createNavigationRow(title,{icon:ACTION_ICONS.room,details,modifiedAt:item.at,disclosure});
        row.dataset.workflowPath=item.path;area.append(row,children);return area;
    }
    private async toggle(project:string,item:WorkflowFamilyItem,button:HTMLButtonElement,children:HTMLElement) {
        const opening=children.hidden;children.hidden=!opening;button.setAttribute('aria-expanded',String(opening));
        button.classList.toggle('is-expanded',opening);
        if(!opening) return;
        const route=roomRoute(item.path)!;button.disabled=true;
        try {
            const view=await this.api.readBranch({projectId:project,runId:route.chainId!,branchId:route.branchId!,operationId:randomUUID()});
            children.replaceChildren(...workflowChildren(project,view,route.invocationId).map(r=>this.row(project,r)));
        } catch(error){children.hidden=true;button.setAttribute('aria-expanded','false');throw error;}
        finally{button.disabled=false;}
    }
}
