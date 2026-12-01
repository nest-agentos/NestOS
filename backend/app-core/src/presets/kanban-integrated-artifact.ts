import {createModuleLogger,sha256HexSync} from '@nestos/common';
import {gitWorkspace} from '@nestos/git-delivery/repositories';
import {jobKey,safeCode} from '@nestos/kanban/integration';
import type {ReviewJob,ReviewSnapshot} from '@nestos/kanban-development';
import {requireValue} from '../kanban/validation';
import type {DevelopmentReviewOptions} from './kanban-development-review';
import {developmentWorkspace} from './kanban-development-workspace';
import {integratedContributionKey,type ManagementScope} from './kanban-management-scope-catalog';
import {managementBatch,type ManagementSource} from './kanban-management-snapshot';

type Ports=Pick<DevelopmentReviewOptions,'journal'|'service'|'remote'|'provider'>;
type Integration={operationId:string;scopeId:string;sourceVersion:string;targetHead:string};
type Cleanup={phase:string;boardId:string;itemId:string};
const hash=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const log=createModuleLogger('kanban-integrated-artifact');
export const integratedArtifactBasis=(snapshot:ReviewSnapshot)=>
    (snapshot.context as {integratedArtifact?:{operationId:string}}|undefined)?.integratedArtifact;

export async function integratedArtifactSnapshot(ports:Ports,scope:ManagementScope,basis?:ReviewSnapshot):Promise<ReviewSnapshot|undefined>{
    const completed=scope.contributors.filter(row=>row.dispatchId&&row.worktreeId);
    if(!completed.length||completed.length!==scope.contributors.length)return;
    const cleanup=await ports.journal.getMany<Cleanup>(completed.map(row=>'worktree-cleanup:'+row.worktreeId));
    if(!cleanup.some((row,index)=>row?.phase==='cleaned'&&row.boardId===scope.boardId&&row.itemId===completed[index].itemId))return;
    const started=Date.now(),keys=completed.map(row=>integratedContributionKey(scope.boardId,scope.ownerId,row.dispatchId!));
    const receipts=await ports.journal.getMany<Integration>(keys),id=receipts[0]?.operationId;
    try{
        requireValue(id&&receipts.every(row=>row?.operationId===id&&row.scopeId===scope.id),'OPERATION_INTEGRATION_RECEIPT_REQUIRED');
        const merged=await ports.journal.get<ReviewJob>(jobKey(id));
        const target=(merged?.result as {targetHead?:string}|undefined)?.targetHead;
        requireValue(merged?.phase==='settled'&&merged.state==='succeeded'&&merged.action==='merge'&&target&&hash.test(target)
            &&merged.scopeId===scope.id&&merged.boardId===scope.boardId&&merged.itemId===scope.ownerId,'OPERATION_INTEGRATION_RECEIPT_REQUIRED');
        await validateContributors(ports,scope,merged,receipts,target);
        const snapshot=await bindArtifactTarget(ports,scope,merged,target,basis);
        log.info('Integrated artifact source verified',{operationId:id,scopeId:scope.id,stage:'artifact.source',result:'success',durationMs:Date.now()-started});
        return snapshot;
    }catch(error){
        log.warn('Integrated artifact source rejected',{operationId:id??scope.id,scopeId:scope.id,stage:'artifact.source',result:'failure',
            code:safeCode(error,'OPERATION_INTEGRATION_RECEIPT_REQUIRED'),durationMs:Date.now()-started});throw error;
    }
}

async function validateContributors(ports:Ports,scope:ManagementScope,merged:ReviewJob,receipts:Array<Integration|undefined>,target:string){
    const batch=managementBatch(merged.snapshot);
    requireValue(batch.boardId===scope.boardId&&batch.ownerId===scope.ownerId&&batch.projectId===scope.projectId&&batch.scopeId===scope.id
        &&batch.sources.length===scope.contributors.length,'OPERATION_SCOPE_MISMATCH');
    const workflow=await ports.service.workflow(scope.boardId);
    for(const [index,contributor] of scope.contributors.entries()){
        const source=batch.sources.find(row=>row.itemId===contributor.itemId&&row.dispatchId===contributor.dispatchId);
        const item=(await ports.service.item(scope.boardId,contributor.itemId)).item;
        const latest=Object.values(workflow.dispatches).filter(row=>row.itemId===item.id).sort((a,b)=>b.attempt-a.attempt)[0];
        requireValue(source&&contributorMatches(source,contributor.worktreeId,receipts[index],target)&&latest?.id===contributor.dispatchId
            &&!item.deletedAt&&['review','completed'].includes(item.status)
            &&['succeeded','accepted'].includes(latest?.outcome??''),'OPERATION_SCOPE_CHANGED');
    }
}

function contributorMatches(source:ManagementSource,worktreeId:string|undefined,receipt:Integration|undefined,target:string){
    return receipt?.targetHead===target&&receipt.sourceVersion===source.snapshot.sourceVersion
        &&(source.snapshot.context as {worktreeId?:string}).worktreeId===worktreeId;
}

async function bindArtifactTarget(ports:Ports,scope:ManagementScope,merged:ReviewJob,integrated:string,basis?:ReviewSnapshot):Promise<ReviewSnapshot>{
    const context=merged.snapshot.context as {targetBranch:string};
    requireValue(!basis||integratedArtifactBasis(basis)?.operationId===merged.id&&basis.sourceVersion===merged.snapshot.sourceVersion,'OPERATION_SOURCE_CHANGED_REBUILD');
    const target=await developmentWorkspace(ports.remote,ports.provider,scope.projectId,async process=>{
        const git=(args:string[],allowFailure=false)=>gitWorkspace(process,'/workspace',args,allowFailure);
        const head=(await git(['rev-parse','--verify','HEAD^{commit}'])).stdout.trim();
        const branch=(await git(['symbolic-ref','--quiet','HEAD'])).stdout.trim();
        const candidate=basis?.targetVersion??head;
        requireValue(hash.test(candidate)&&hash.test(head)&&branch==='refs/heads/'+context.targetBranch,'OPERATION_TARGET_CHANGED_REANALYZE');
        requireValue((await git(['merge-base','--is-ancestor',integrated,candidate],true)).code===0
            &&(candidate===head||(await git(['merge-base','--is-ancestor',candidate,head],true)).code===0),'OPERATION_RESULT_TARGET_REWRITTEN');
        return candidate;
    });
    const sourceVersion=merged.snapshot.sourceVersion;
    return {sourceVersion,targetVersion:target,version:sha256HexSync(JSON.stringify([merged.id,sourceVersion,context.targetBranch,target])),
        context:{...context,targetHead:target,integratedArtifact:{operationId:merged.id}}};
}
