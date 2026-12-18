import type {ApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {kanbanJournalOptions} from '../../src/kanban/host-policy';
import {kanbanControlOptions} from '../../src/kanban/control-adapter';
import {swarmExecutor} from '../../src/kanban/swarm-executor';

export async function workflowExecutor(runtime:ApplicationRuntime,boardId:string){
    const journal=new KanbanAutomationJournal(await runtime.vfs.openFileSystem('/'),kanbanJournalOptions);
    const unexpected=async():Promise<never>=>{throw new Error('Unexpected primary executor');};
    const executor=swarmExecutor(runtime.roomWorkflows,journal,boardId,{prepare:unexpected,start:unexpected,inspect:unexpected});
    const control=kanbanControlOptions({swarmWorkflows:runtime.roomWorkflows,calls:{list:async()=>[]}},journal).control;
    const cancel=(executionId:string)=>control.control({executionId,attemptId:executionId,operationId:'cancel',action:'cancel'});
    return {executor,journal,cancel};
}
