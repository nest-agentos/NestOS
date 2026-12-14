import {createModuleLogger,sha256HexSync} from '@nestos/common';
import type {RoomScope} from '@nestos/app-contracts/services';
import type {WorkflowModelInput,WorkflowRepositoryFactory} from './workflow-repository';
import type {RoomRecord} from './store';
import {estimateRoomTokens} from './token-estimate';
import {fail,findMember} from './rules';
import type {ChatMessage} from '@nestos/llm-context';
import {participantReadTools,invokeWorkflowTool} from './workflow-tools';
import {roomErrorCode} from './turn-result';
import type {WorkflowRepository,WorkflowTurnState} from './workflow-repository';
import {compileBoardContext} from '@nestos/llm-swarm';
import {discussionOverrides} from './workflow-discussion';

const budgetLog=createModuleLogger('room-turn-budget');

async function memberReads(db:WorkflowRepository,scope:WorkflowTurnState,turn:string,author:string,message:ChatMessage) {
    const view=db.readWorkflow(scope.runId,scope.branchId),row=view.invocations.find(r=>r.invocationId===scope.invocationId)!;
    const node=view.plan.nodes.find(n=>n.nodeId===row.nodeId)!;
    const phase=turn+'-research';
    const live=node.lifecycleMode==='interactive';
    await db.appendExchange(row.invocationId,phase,0,()=>{
        const results=(message.tool_calls ?? []).map((call,index)=>{
            const name=call.function?.name ?? '',op=phase+'-'+index;
            let output:unknown;
            try {
                if (!participantReadTools.has(name) && !(live && name==='commit_blackboard_snapshot' && message.tool_calls?.length===1))
                    fail('WORKFLOW_TOOL_NOT_ALLOWED');
                output=invokeWorkflowTool({row,node,db,author,provider:''},op,call);
            } catch (error) {output={error:roomErrorCode(error)};}
            db.audit.record(row,op,'tool',{actorId:author,toolExchange:{name,input:call.function?.arguments,output}},turn);
            return {role:'tool' as const,tool_call_id:call.id,content:JSON.stringify(output)};
        });
        return {message,results,invalid:false};
    });
    return db.exchanges(row.invocationId,phase)[0]!.results.map(result=>String(result.content));
}


export interface RoomTurnGuard {
    authorize():Promise<void>;
    reserve(input:Pick<WorkflowModelInput,'messages'> & Partial<WorkflowModelInput>,maximum:number):Promise<void>;
    memberReads(alias:string,message:ChatMessage):Promise<string[]>;
    discussionContext?():string;
    allowance(minimum:number,desired:number):number;
    uncertain(output:unknown):void;
    finish(used:number,output:unknown):void;
}

interface TurnBudget {
    db:WorkflowRepository;
    row:WorkflowTurnState;
    room:RoomRecord;
    turn:string;
    op:string;
    legacy:boolean;
}

function turnAllowance({db,row,room,turn,op,legacy}:TurnBudget):RoomTurnGuard['allowance'] {
    const peers=batchPeers(room,turn);
    return (minimum,desired)=>{
        if (legacy) return Math.min(desired,Math.max(0,room.settings.tokenBudget-room.usedTokens));
        const {available,waiting,waitingPeers}=db.availableBudget(op,row.rootRunId,peers);
        if (available<minimum) {
            if (waiting) return fail('WORKFLOW_RATE_QUEUED');
            budgetLog.warn('workflow.turn.budget',{operationId:op,invocationId:row.invocationId,stage:'admission',result:'failure',
                code:'BUDGET_EXCEEDED',availableTokens:available,minimumTokens:minimum});
            return fail('BUDGET_EXCEEDED');
        }
        const share=Math.floor(available/(1+(waitingPeers ?? 0)));
        if (share<minimum && waiting) return fail('WORKFLOW_RATE_QUEUED');
        return Math.min(desired,share>=minimum?share:available);
    };
}

function turnReservation({db,row,room,turn,op,legacy}:TurnBudget,check:()=>Promise<void>,
    provider:(connection:string)=>Promise<string>):RoomTurnGuard['reserve'] {
    return async (input,maximum)=>{
        await check();
        const {messages,connectionSnapshot:_credentials,...modelParameters}=input;
        const key=await provider(input.connectionId ?? '');
        const admission=db.admitModel(op,row.invocationId,key,input.model ?? '',maximum);
        if (!admission) return fail('WORKFLOW_RATE_QUEUED');
        if (admission==='settled') return fail('WORKFLOW_MODEL_ALREADY_SETTLED');
        try {if (!legacy) db.reserveBudget(op,row.rootRunId,maximum,room.lifecycleMode==='interactive'?row:undefined,true);}
        catch (error) {db.releaseModel(op,'undispatched');throw error;}
        db.audit.record(row,op+'-request','model',{renderedPromptHash:sha256HexSync(JSON.stringify(messages)),
            renderedMessages:messages,modelParameters},turn);
    };
}

export function workflowTurnGuard(repository:WorkflowRepositoryFactory,authorize:(project:string)=>Promise<void>,provider:(connection:string)=>Promise<string>) {
    return async (scope:RoomScope,room:RoomRecord,turn:string):Promise<RoomTurnGuard>=>{
        const db=await repository(scope.projectId);
        const lookup=()=>db.turnState(scope.roomId);
        const row=lookup(), op='model-'+turn, legacy=db.hasLegacyRoomBudget(row.invocationId);
        const budget={db,row,room,turn,op,legacy};
        if (row.runId!==room.chainId || row.branchId!==room.workflowBranchId) return fail('ROOM_CHAIN_SCOPE');
        const check=async()=>{
            await authorize(scope.projectId);
            const current=lookup();
            if (Date.now()>=current.deadline) return fail('WORKFLOW_TIMEOUT');
            if (current.status!=='running' || (current.phaseId ?? current.invocationId)!==scope.operationId) return fail('WORKFLOW_TURN_STOPPED');
        };
        const discussionContext=room.lifecycleMode==='interactive'?()=>{
            const roomData=db.roomDocument(room.id);
            const evidence=db.board.read(row.invocationId).map(record=>record.entry);
            const board=compileBoardContext(evidence,room.settings.tokenBudget,estimateRoomTokens);
            return JSON.stringify({board:JSON.parse(board),humanInstructions:roomData?discussionOverrides(roomData).map(edit=>edit.body):[]});
        }:undefined;
        return {authorize:check,discussionContext,allowance:turnAllowance(budget),reserve:turnReservation(budget,check,provider),
            async memberReads(alias,message) {await check();return memberReads(db,row,turn,alias,message);},
            uncertain(output) {db.audit.record(row,op+'-unverified','model',{modelOutput:output},turn);},
            finish(used,output) {
                if (!legacy) db.settleBudget(op+'-usage',op,used);
                db.releaseModel(op,used);
                db.audit.record(row,op+'-response','model',{modelOutput:output},turn);
            },
        };
    };
}

function batchPeers(room:RoomRecord,turn:string):string[] {
    const batch=room.active?.batch;
    return batch?.plan?.entries.filter(entry=>turn!==entry.id && turn!==entry.id+'-reply' && !batch.results?.[entry.id] &&
        findMember(room.settings,entry.speaker)?.target.kind==='connection').map(entry=>'model-'+entry.id) ?? [];
}
