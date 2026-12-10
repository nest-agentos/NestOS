import {ACTION_ICONS,randomUUID,t} from '@nestos/common';
import {roomRoute,workflowRoot,workflowChildren,type WorkflowFamilyItem} from '@nestos/app-contracts';
import type {RoomWorkflowOperatorPort,WorkflowRunCursor,WorkflowRunFilter} from '@nestos/app-contracts/services';
import {createNavigationRow,navigationTimeDetails} from '@nestos/vfs-ui';
import {InlineConfirmButton} from '@nestos/workbench-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {chainButton,chainElement} from './chain-plan';

/** The summary read is paged. Only an explicit disclosure reads the branch cut. */
export class WorkflowFamilyList {
    readonly element=chainElement('section');
    private readonly bar=chainElement('div');
    private readonly rows=chainElement('div');
    private readonly filter=chainElement('select');
    private readonly archivedToggle=chainElement('button');
    private readonly disposables: Array<() => void> = [];
    private generation=0;
    private project?:string;
    private showArchived=false;
    constructor(private api:RoomWorkflowOperatorPort,private open:(path:string)=>Promise<unknown>,private report:(error:unknown)=>void,
        private readonly onArchive?:(path:string,archived:boolean)=>Promise<void>) {
        this.element.className='workbench-workflow-families';
        this.element.hidden=true;
        this.bar.className='workbench-workflow-families__bar';
        this.filter.setAttribute('aria-label',t('room.workflow.runFilter'));
        const statuses=['running','waiting_approval','completed'] as const;
        this.filter.append(new Option(t('room.workflow.runFilter.all'),''),...statuses.map(id=>new Option(t(`room.workflow.state.${id}`),id)));
        this.filter.onchange=()=>this.invalidate();
        this.archivedToggle.type='button';
        this.archivedToggle.className='workbench-tags-drawer__archived-toggle';
        this.archivedToggle.dataset.action='toggle-archived';
        this.archivedToggle.textContent=t('workbench.tags.showArchived');
        this.archivedToggle.setAttribute('aria-pressed','false');
        this.archivedToggle.onclick=()=>{
            this.showArchived=!this.showArchived;
            this.archivedToggle.classList.toggle('is-active',this.showArchived);
            this.archivedToggle.setAttribute('aria-pressed',String(this.showArchived));
            this.invalidate();
        };
        this.bar.append(this.filter,this.archivedToggle);
        this.element.append(this.bar,this.rows);
    }
    show(project?:string) {
        if(project===this.project) return;
        this.project=project;const version=++this.generation;
        this.disposeRows();
        this.rows.replaceChildren();this.element.hidden=!project;
        if(project) void this.page(project,version).catch(this.report);
    }
    invalidate(project?:string) {
        if (!this.project || project && this.project!==project) return;
        void this.reload(this.project).catch(this.report);
    }
    private disposeRows() {
        for (const dispose of this.disposables.splice(0)) dispose();
    }
    private async reload(project:string) {
        const version=++this.generation;
        await this.page(project,version);
    }
    private async page(project:string,version:number,after?:WorkflowRunCursor) {
        const status=(this.filter.value || undefined) as WorkflowRunFilter|undefined;
        const result=await this.api.listRuns({projectId:project,operationId:randomUUID(),rootsOnly:true,after,status,archived:this.showArchived});
        if(this.generation!==version) return;
        if (!after) { this.disposeRows(); this.rows.replaceChildren(); }
        else this.rows.querySelector('[data-workflow-more]')?.remove();
        for(const item of result.runs) this.rows.append(this.row(project,workflowRoot(project,item),true));
        if(result.next) {
            const more=chainButton(t('room.chain.more'),()=>{more.disabled=true;void this.page(project,version,result.next).catch(e=>{more.disabled=false;this.report(e);});});
            more.dataset.workflowMore='';this.rows.append(more);
        }
    }
    private row(project:string,item:WorkflowFamilyItem,root=false) {
        const area=chainElement('div'),children=chainElement('div'),title=chainButton([item.title,item.progress].filter(Boolean).join(' · '),()=>void this.open(item.path).catch(this.report));
        children.className='workbench-tag-family__children';children.hidden=true;
        const disclosure=item.hasChildren?chainButton('',()=>void this.toggle(project,item,disclosure!,children).catch(this.report)):undefined;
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
        const button=new InlineConfirmButton({
            className:'workbench-tag-row__archive',
            action:archived?'unarchive':'archive',
            confirmAction:archived?'confirm-unarchive':'confirm-archive',
            icon:archived?ACTION_ICONS.unarchive:ACTION_ICONS.archive,
            confirmIcon:ACTION_ICONS.markRead,
            label:t(archived?'workbench.tags.unarchive':'workbench.tags.archive'),
            confirmLabel:t(archived?'workbench.tags.confirmUnarchive':'workbench.tags.confirmArchive'),
            onConfirm:async()=>{
                if (this.onArchive) await this.onArchive(item.path,!archived);
                else if (route?.chainId && route.branchId) {
                    await this.api.change({projectId:route.projectId,runId:route.chainId,branchId:route.branchId,operationId:randomUUID(),kind:archived?'unarchive':'archive'});
                }
                this.invalidate();
            },
            onError:this.report,
        });
        this.disposables.push(()=>button.destroy());
        row.classList.add('workbench-workflow-row');
        row.append(button.element);
    }
    private async toggle(project:string,item:WorkflowFamilyItem,button:HTMLButtonElement,children:HTMLElement) {
        const opening=children.hidden;children.hidden=!opening;button.setAttribute('aria-expanded',String(opening));
        button.classList.toggle('is-expanded',opening);
        if(!opening) return;
        const route=roomRoute(item.path)!;button.disabled=true;
        try {
            const view=await this.api.readBranch({projectId:project,runId:route.chainId!,branchId:route.branchId!,operationId:randomUUID()});
            children.replaceChildren(...workflowChildren(project,view,route.invocationId).map(r=>this.row(project,r,false)));
        } catch(error){children.hidden=true;button.setAttribute('aria-expanded','false');throw error;}
        finally{button.disabled=false;}
    }
}
