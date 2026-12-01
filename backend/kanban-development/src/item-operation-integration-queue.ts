import {claimQueuedJournalResource,jobKey,releaseQueuedJournalResource} from '@nestos/kanban/integration';
import type {ReviewJob,ReviewOperationsOptions} from './item-operation-types';

export const waitingIntegrationTarget='OPERATION_WAITING_INTEGRATION_TARGET';

export async function claimIntegrationTarget(options:ReviewOperationsOptions,job:ReviewJob):Promise<boolean> {
    const target=job.integrationTarget;
    if(!target)return true;
    const started=Date.now(),entry={id:job.id,fingerprint:job.fingerprint};
    const claimed=await claimQueuedJournalResource(options.journal,target,entry,async owner=>{
        const previous=await options.journal.get<ReviewJob>(jobKey(owner.id));
        return previous?.fingerprint===owner.fingerprint&&previous.integrationTarget===target&&previous.phase==='settled';
    });
    if(job.code!==waitingIntegrationTarget||claimed)options.log({operationId:job.id,boardId:job.boardId,itemId:job.itemId,
        stage:'integration.target.claim',result:'success',reason:claimed?'admitted':'queued',durationMs:Date.now()-started});
    return claimed;
}

export async function releaseIntegrationTarget(options:ReviewOperationsOptions,job:ReviewJob):Promise<void> {
    if(job.integrationTarget&&job.phase==='settled')
        await releaseQueuedJournalResource(options.journal,job.integrationTarget,{id:job.id,fingerprint:job.fingerprint});
}
