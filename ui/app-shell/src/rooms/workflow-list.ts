import {createModuleLogger, randomUUID} from '@nestos/common';
import type {WorkflowFamilyList} from './workflow-family';

const log = createModuleLogger('workflow-list');
export type WorkflowList = Pick<WorkflowFamilyList, 'element' | 'show' | 'invalidate'>;

/** A project list needs no workflow controls until the swarm scope is selected. */
export function workflowList(...[api, open, report, archive]: ConstructorParameters<typeof WorkflowFamilyList>): WorkflowList {
    const element = document.createElement('section');
    element.hidden = true;
    let list: WorkflowList | undefined, current: string | undefined, loading = false;
    const load = async () => {
        const operationId = randomUUID(), started = performance.now();
        loading = true;
        try {
            const {WorkflowFamilyList} = await import('./workflow-family');
            if (!current) return;
            list = new WorkflowFamilyList(api, open, report, archive, element);
            list.show(current);
            log.debug('workflow.list', {operationId, stage: 'load', result: 'success', durationMs: performance.now() - started});
        } catch (error) {
            log.warn('workflow.list', {operationId, stage: 'load', result: 'failure', code: 'WORKFLOW_LIST_LOAD_FAILED', durationMs: performance.now() - started});
            if (current) report(error);
        } finally {loading = false;}
    };
    return {
        element, invalidate: project => list?.invalidate(project),
        show(project) {
            current = project;
            if (list) list.show(project);
            else if (current && !loading) void load();
        },
    };
}
