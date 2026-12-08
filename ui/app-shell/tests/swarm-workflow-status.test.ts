// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import {WorkflowRunPage} from '../src/rooms/workflow-page';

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
