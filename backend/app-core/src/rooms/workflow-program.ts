import type {Decision, DurableTaskProgram} from '@nestos/durable-kernel';

export interface WorkflowJob {projectId:string; runId:string; branchId:string}
interface Admission extends WorkflowJob {operationId:string}
interface State extends Admission {step:number; retryAt?:number}
export const workflowEffect = {kind:'room.workflow.advance',version:'1'};
export const workflowProgram: DurableTaskProgram<State,Admission,null> = {
    manifest:{kind:'room.workflow',version:'1'},
    init: job => advance({...job,step:0}),
    reduce(state,event) {
        if (event.type==='timer-fired' && state.retryAt!==undefined) return advance({...state,step:state.step+1,retryAt:undefined});
        if (event.type==='effect-failed') return {state:{...state},next:{type:'fail',error:event.error}};
        if (event.type!=='effect-completed' || event.effectId!=='advance-'+state.step) return wait({...state});
        const result = event.result as {retryAt?:number};
        return result.retryAt===undefined ? {state:{...state},next:{type:'complete',output:null}} : wait({...state,retryAt:result.retryAt});
    },
};

function wait(state: State): Decision<State,null> {
    const on = state.retryAt===undefined ? {type:'effect' as const,id:'advance-'+state.step}
        : {type:'timer' as const,id:'workflow-tick',at:state.retryAt};
    return {state,next:{type:'wait',on}};
}

function advance(state: State): Decision<State,null> {
    const {projectId,runId,branchId,step} = state;
    return {...wait(state), actions:[{type:'effect',effect:{...workflowEffect,id:'advance-'+step,
        idempotencyKey:state.operationId+'-'+step,request:{projectId,runId,branchId},timeoutMs:30_000,retry:{maxAttempts:3,backoffMs:500}}}]};
}
