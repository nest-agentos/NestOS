import {sha256HexSync} from '@nestos/common';
import type {RoomScope} from '@nestos/app-contracts/services';
import type {WorkflowModelInput,WorkflowRepositoryFactory} from './workflow-repository';
import type {RoomRecord} from './store';
import {fail} from './rules';

export interface RoomTurnGuard {
    authorize():Promise<void>;
    reserve(input:Pick<WorkflowModelInput,'messages'> & Partial<WorkflowModelInput>,maximum:number):Promise<void>;
    uncertain(output:unknown):void;
    finish(used:number,output:unknown):void;
}

export function workflowTurnGuard(repository:WorkflowRepositoryFactory,authorize:(project:string)=>Promise<void>) {
    return async (scope:RoomScope,room:RoomRecord,turn:string):Promise<RoomTurnGuard>=>{
        const db=await repository(scope.projectId);
        const lookup=()=>db.turnState(scope.roomId);
        const row=lookup(), op='model-'+turn, legacy=db.hasLegacyRoomBudget(row.invocationId);
        if (row.runId!==room.chainId || row.branchId!==room.workflowBranchId) return fail('ROOM_CHAIN_SCOPE');
        const check=async()=>{
            await authorize(scope.projectId);
            const current=lookup();
            if (Date.now()>=current.deadline) return fail('WORKFLOW_TIMEOUT');
            if (current.status!=='running' || (current.phaseId ?? current.invocationId)!==scope.operationId) return fail('WORKFLOW_TURN_STOPPED');
        };
        return {authorize:check,async reserve(input,maximum){
            await check();
            const {messages,connectionSnapshot:_credentials,...modelParameters}=input;
            if (!legacy) db.reserveBudget(op,row.rootRunId,maximum);
            db.audit.record(row,op+'-request','model',{renderedPromptHash:sha256HexSync(JSON.stringify(messages)),
                renderedMessages:messages,modelParameters},turn);
        },uncertain(output){
            db.audit.record(row,op+'-unverified','model',{modelOutput:output},turn);
        },finish(used,output){
            if (!legacy) db.settleBudget(op+'-usage',op,used);
            db.audit.record(row,op+'-response','model',{modelOutput:output},turn);
        }};
    };
}
