import {ACTION_ICONS,randomUUID,t} from '@nestos/common';
import {roomRoute,workflowRoot,workflowChildren,type WorkflowFamilyItem} from '@nestos/app-contracts';
import type {RoomWorkflowOperatorPort,WorkflowRunCursor,WorkflowRunFilter} from '@nestos/app-contracts/services';
import {createNavigationRow,navigationTimeDetails} from '@nestos/vfs-ui';
import {createSwarmStatusBadge} from '@nestos/workbench-ui';
import {archiveButton} from '../workbench/archive-button';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {chainButton,chainElement} from './chain-elements';
import {roomOperation} from './operations';
import {computeStageStates} from './workflow-stages';

/** The summary read is paged. Only an explicit disclosure reads the branch cut. */
export class WorkflowFamilyList {
    private readonly bar=chainElement('div');
    private readonly rows=chainElement('div');
    private readonly filter=chainElement('select');
    private readonly archivedToggle=chainElement('button');
    private generation=0;
    private loading?:number;
    private refreshPending=false;
    private project?:string;
    private showArchived=false;
    constructor(private api:RoomWorkflowOperatorPort,private open:(path:string)=>Promise<unknown>,private report:(error:unknown)=>void,
        private readonly onArchive?:(path:string,archived:boolean)=>Promise<void>, readonly element = chainElement('section')) {
        this.element.className='workbench-workflow-families';
        this.element.hidden=true;
        this.bar.className='workbench-workflow-families__bar';
        this.filter.setAttribute('aria-label',t('room.workflow.runFilter'));
        const statuses=['running','waiting_approval','completed'] as const;
        this.filter.append(new Option(t('room.workflow.runFilter.all'),''),...statuses.map(id=>new Option(t(`room.workflow.state.${id}`),id)));
        this.filter.onchange=()=>this.filterChanged();
        this.archivedToggle.type='button';
        this.archivedToggle.className='workbench-tags-drawer__archived-toggle';
        this.archivedToggle.dataset.action='toggle-archived';
        this.archivedToggle.textContent=t('workbench.tags.showArchived');
        this.archivedToggle.setAttribute('aria-pressed','false');
        this.archivedToggle.onclick=()=>{
            this.showArchived=!this.showArchived;
            this.archivedToggle.classList.toggle('is-active',this.showArchived);
            this.archivedToggle.setAttribute('aria-pressed',String(this.showArchived));
            this.filterChanged();
        };
        this.bar.append(this.filter,this.archivedToggle);
        this.element.append(this.bar,this.rows);
    }
    show(project?:string) {
        if(project===this.project) return;
        this.loading=undefined;
        this.refreshPending=false;
        this.project=project;const version=++this.generation;
        this.rows.replaceChildren();this.element.hidden=!project;
        if(project) this.loadPage(project, version);
    }
    invalidate(project?:string) {
        if (!this.project || project && this.project!==project) return;
        if (this.loading!==undefined) {this.refreshPending=true;return;}
        this.loadPage(this.project, ++this.generation);
    }
    private filterChanged() {
        // Discard another query's rows, but allow same-query reads to make progress during sustained updates.
        ++this.generation;
        this.invalidate();
    }
    private loadPage(project: string, version: number, after?: WorkflowRunCursor, more?: HTMLButtonElement) {
        if (version !== this.generation || this.loading !== undefined) return;
        this.loading = version;
        if (more) more.disabled = true;
        void this.page(project, version, after).catch(error => {
            if (version !== this.generation || this.refreshPending) return;
            if (more) more.disabled = false;
            this.report(error);
        }).finally(() => {
            if (this.loading !== version) return;
            this.loading = undefined;
            if (this.refreshPending) {
                this.refreshPending=false;
                this.invalidate();
            }
        });
    }
    private async page(project:string,version:number,after?:WorkflowRunCursor) {
        const status=(this.filter.value || undefined) as WorkflowRunFilter|undefined;
        const operationId=randomUUID();
        const result=await roomOperation('room.read','workflow-roots',operationId,()=>this.api.listRuns({
            projectId:project,operationId,rootsOnly:true,after,status,archived:this.showArchived,
        }));
        if(this.generation!==version) return;
        if (!after) { this.rows.replaceChildren(); }
        else this.rows.querySelector('[data-workflow-more]')?.remove();
        for(const item of result.runs) this.rows.append(this.row(project,workflowRoot(project,item),true,item.status==='partial_completed'));
        if(result.next) {
            const more = chainButton(t('room.chain.more'), () => this.loadPage(project, version, result.next, more));
            more.dataset.workflowMore='';this.rows.append(more);
        }
    }
    private row(project:string,item:WorkflowFamilyItem,root=false,partial=false) {
        const area=chainElement('div'),children=chainElement('div'),title=chainButton([item.title,item.progress].filter(Boolean).join(' · '),()=>void this.open(item.path).catch(this.report));
        let badge: HTMLElement | undefined;
        const warn=(visible:boolean)=>{
            if (!visible) return badge?.remove();
            badge ??= createSwarmStatusBadge(t('room.workflow.state.partial_completed'),'warning');
            title.append(badge);
        };
        if (partial) warn(true);
        children.className='workbench-tag-family__children';children.hidden=true;
        const disclosure=item.hasChildren?chainButton('',()=>void this.toggle(project,item,disclosure!,children,warn)):undefined;
        disclosure?.setAttribute('aria-label',t('room.workflow.children'));disclosure?.setAttribute('aria-expanded','false');
        const details=navigationTimeDetails({createdAt:item.at||undefined},nestOSVFSPresentation);
        const {row}=createNavigationRow(title,{icon:ACTION_ICONS.room,details,modifiedAt:item.at,disclosure});
        row.dataset.workflowPath=item.path;
        if (root) this.appendArchiveButton(row,item);
        area.append(row,children);return area;
    }
    private appendArchiveButton(row:HTMLElement,item:WorkflowFamilyItem) {
        const route=roomRoute(item.path);
        const canArchive=Boolean(route && !route.invocationId && (route.chainId && route.branchId || route.roomId && !route.branchId && this.onArchive));
        if (!canArchive) return;
        const archived=Boolean(item.archived ?? this.showArchived);
        const button = archiveButton(archived, async () => {
            if (this.onArchive) await this.onArchive(item.path, !archived);
            else if (route?.chainId && route.branchId) {
                await this.api.change({projectId:route.projectId,runId:route.chainId,branchId:route.branchId,
                    operationId:randomUUID(),kind:archived?'unarchive':'archive'});
            }
            this.invalidate();
        }, this.report);
        row.classList.add('workbench-workflow-row');
        row.append(button);
    }
    private async toggle(project:string,item:WorkflowFamilyItem,button:HTMLButtonElement,children:HTMLElement,warn:(partial:boolean)=>void) {
        if (!this.rows.contains(button)) return;
        const opening=children.hidden;children.hidden=!opening;button.setAttribute('aria-expanded',String(opening));
        if(!opening) return;
        const route=roomRoute(item.path)!;button.disabled=true;
        try {
            const view=await this.api.readBranch({projectId:project,runId:route.chainId!,branchId:route.branchId!,operationId:randomUUID()});
            if (!this.rows.contains(button)) return;
            if (!route.invocationId) warn(computeStageStates(view.plan,view.invocations).stages.some(s=>s.displayStatus==='partial_completed'));
            const partial=new Set(view.invocations.filter(i=>i.status==='partial_completed').map(i=>i.invocationId));
            children.replaceChildren(...workflowChildren(project,view,route.invocationId).map(r=>
                this.row(project,r,false,partial.has(roomRoute(r.path)?.invocationId ?? ''))));
        } catch(error){
            if (!this.rows.contains(button)) return;
            children.hidden=true;button.setAttribute('aria-expanded','false');this.report(error);
        }
        finally{button.disabled=false;}
    }
}
