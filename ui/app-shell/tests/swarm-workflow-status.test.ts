// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import {WorkflowRunPage} from '../src/rooms/workflow-page';
import {renderSessionCards} from '../src/rooms/workflow-session';

function partialBranch(branchId:string) {
    const node={nodeId:'review',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate'}};
    const partial={nodeId:node.nodeId,invocationId:'original',attemptSeq:1,status:'partial_completed',
        errorCode:'SCATTER_PARTIAL',publishedSnapshotId:'partial'};
    const complete={...partial,invocationId:'latest',attemptSeq:2,status:'completed',errorCode:undefined,publishedSnapshotId:'full'};
    const scoped={...complete,scopeTag:'single',invocationId:'scoped',publishedSnapshotId:'private'};
    return {plan:{title:'Review',nodes:[node]},snapshots:[],branches:[{branchId:'a'},{branchId:'b'}],
        budget:{limit:100,spent:25,reserved:0},invocations:branchId==='a'?[partial,scoped]:[complete,partial]};
}

it('warns about partial delivery on the current branch and compares only current aggregate snapshots',async()=>{
    const readBranch=vi.fn(async ({branchId})=>partialBranch(branchId)), schedule=vi.fn();
    const readSnapshot=vi.fn(async ({snapshotId})=>({entries:[{title:snapshotId,body:'value'}]}));
    const page=new WorkflowRunPage({readBranch,readSnapshot} as unknown as RoomWorkflowOperatorPort,'root','run','a',
        async()=>[],()=>{},async work=>{await work();},schedule,async()=>{});
    await page.refresh();
    const warning='.workbench-swarm-badge[data-tone="warning"]';
    expect(page.element.querySelector('.swarm-node-card '+warning)?.textContent).toBe(t('room.workflow.state.partial_completed'));
    expect(page.element.querySelector('.swarm-run-summary '+warning)?.textContent).toBe(t('room.workflow.partialStages',{count:1}));
    expect(page.element.querySelector('.swarm-callout--warning')?.textContent).toContain('SCATTER_PARTIAL');
    expect(page.element.querySelector('.swarm-callout--danger')).toBeNull();
    expect(schedule).toHaveBeenLastCalledWith(false);
    expect(readBranch).toHaveBeenCalledTimes(1);
    const compare=[...page.element.querySelectorAll('button')].find(b=>b.textContent===t('room.workflow.compare'))!;
    compare.click();
    await vi.waitFor(()=>expect(page.element.querySelectorAll('.swarm-comparison-col')).toHaveLength(2));
    const [a,b]=page.element.querySelectorAll('.swarm-comparison-col');
    expect(a!.querySelector('.swarm-board-entry '+warning)?.textContent).toBe(t('room.workflow.state.partial_completed'));
    expect(a!.querySelector('h5')?.textContent).toBe('partial');
    expect(b!.querySelector(warning)).toBeNull();
    expect(b!.querySelector('h5')?.textContent).toBe('full');
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    await page.destroy();
});

it('uses warning badges for partially completed session cards',()=>{
    const host=document.createElement('section');
    renderSessionCards(host,[{runId:'run',branchId:'a',status:'partial_completed',title:'Review',summary:''}],vi.fn());
    expect(host.querySelector('[data-tone="warning"]')?.textContent).toBe(t('room.workflow.state.partial_completed'));
});

it('shows rate queue waiting and keeps terminal failures distinct', async () => {
    const nodes = ['queued', 'failed'].map(nodeId => ({nodeId, dependsOn: [], onSignal: [],
        executor: {nodeKind: 'deterministic_gate', registeredGateId: 'valid-claim-citations'}}));
    const readBranch = vi.fn().mockResolvedValue({
        plan:{title:'Review',nodes}, snapshots:[], branches:[], budget:{limit:100,spent:0,reserved:0},
        invocations:[{invocationId:'queued',nodeId:'queued',status:'queued',errorCode:'WORKFLOW_RATE_QUEUED',attemptSeq:1},
            {invocationId:'failed',nodeId:'failed',status:'blocked',errorCode:'GATE_REJECTED',attemptSeq:1}],
    });
    const schedule = vi.fn();
    const page = new WorkflowRunPage({readBranch} as unknown as RoomWorkflowOperatorPort,'root','run','branch',
        async()=>[],()=>{},async action=>{await action();},schedule,async()=>{});
    await page.refresh();
    expect(page.element.querySelector('.swarm-node-card[data-tone="info"]')?.textContent).toContain(t('room.workflow.rateQueued'));
    expect(page.element.textContent).not.toContain('WORKFLOW_RATE_QUEUED');
    expect(page.element.querySelector('.swarm-callout--danger')?.textContent).toContain('GATE_REJECTED');
    expect(schedule).toHaveBeenCalledWith(true);
});

it('keeps a queued interactive run visible and opens the room only after it is assigned',async()=>{
    const node={nodeId:'discussion',lifecycleMode:'interactive',dependsOn:[],onSignal:[],
        executor:{nodeKind:'swarm_room',settings:{title:'Discussion'}}};
    const row={nodeId:'discussion',invocationId:'request',attemptSeq:1,status:'queued',errorCode:'WORKFLOW_RATE_QUEUED'};
    const view={plan:{title:'Review',nodes:[node]},snapshots:[],budget:{limit:100,spent:0,reserved:0}};
    const readBranch=vi.fn().mockResolvedValueOnce({...view,invocations:[row]})
        .mockResolvedValue({...view,invocations:[{...row,status:'running',roomId:'assigned'}]});
    const schedule=vi.fn(),mount=vi.fn(),destroy=vi.fn(),renderRoom=vi.fn().mockReturnValue({mount,destroy});
    const page=new WorkflowRunPage({readBranch} as unknown as RoomWorkflowOperatorPort,'root','run','branch',
        async()=>[],()=>{},async action=>{await action();},schedule,async()=>{},undefined,undefined,undefined,undefined,renderRoom);
    await page.refresh();
    expect(schedule).toHaveBeenLastCalledWith(true);
    expect(page.element.textContent).toContain(t('room.workflow.rateQueued'));
    expect(renderRoom).not.toHaveBeenCalled();
    await page.refresh();
    expect(renderRoom).toHaveBeenCalledWith('assigned',false);
    expect(schedule).toHaveBeenLastCalledWith(false);
    expect(page.element.textContent).not.toContain(t('room.workflow.rateQueued'));
    await page.destroy();
    expect(destroy).toHaveBeenCalledOnce();
});

it('discards a pending workflow read when its page is destroyed',async()=>{
    const title=vi.fn(),schedule=vi.fn();
    const readBranch=vi.fn().mockResolvedValue({plan:{title:'Late',nodes:[]},invocations:[],snapshots:[],budget:{}});
    const page=new WorkflowRunPage({readBranch} as unknown as RoomWorkflowOperatorPort,'root','run','branch',
        async()=>[],title,async action=>{await action();},schedule,async()=>{});
    const pending=page.refresh();
    await page.destroy();
    await pending;
    expect(title).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
});

it('pages a long history on demand without scanning every snapshot per card',async()=>{
    const node={nodeId:'review',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate'}};
    const invocations=Array.from({length:10000},(_,i)=>({nodeId:node.nodeId,invocationId:String(i),attemptSeq:i+1,status:'completed'}));
    const snapshots=invocations.map(row=>({producer:row,snapshotId:row.invocationId}));
    const readBranch=vi.fn().mockResolvedValue({plan:{title:'Review',nodes:[node]},snapshots,invocations,budget:{limit:1,spent:0,reserved:0}});
    const page=new WorkflowRunPage({readBranch} as unknown as RoomWorkflowOperatorPort,'root','run','branch',
        async()=>[],()=>{},async action=>{await action();},vi.fn(),async()=>{});
    await page.refresh();
    expect(page.element.querySelectorAll('.swarm-node-card')).toHaveLength(1);
    const history=page.element.querySelector<HTMLDetailsElement>('.swarm-attempt-history')!;
    history.open=true;
    await vi.waitFor(()=>expect(history.querySelectorAll('li')).toHaveLength(50));
    history.querySelector<HTMLButtonElement>(':scope > button')!.click();
    expect(history.querySelectorAll('li')).toHaveLength(100);
    await page.refresh();
    expect(history.open).toBe(true);
    expect(page.element.contains(history)).toBe(true);
    await page.destroy();
});

it('releases a lazily loaded discussion when its owner closes before mounting',async()=>{
    const node={nodeId:'solo',lifecycleMode:'interactive'};
    const readBranch=vi.fn().mockResolvedValue({plan:{title:'Review',nodes:[node]},invocations:[{nodeId:'solo',roomId:'room'}]});
    const mount=vi.fn(),destroy=vi.fn();
    let ready!:()=>void;
    const renderRoom=vi.fn().mockImplementation(()=>new Promise(resolve=>{ready=()=>resolve({mount,destroy});}));
    const page=new WorkflowRunPage({readBranch} as unknown as RoomWorkflowOperatorPort,'root','run','branch',
        async()=>[],()=>{},async work=>{await work();},vi.fn(),async()=>{},undefined,undefined,undefined,undefined,renderRoom);
    const pending=page.refresh();
    await vi.waitFor(()=>expect(renderRoom).toHaveBeenCalledOnce());
    await page.destroy();
    ready();
    await pending;
    expect(mount).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
});
