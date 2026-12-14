import {expect,it,vi} from 'vitest';
import {workflowModelExit} from '../src/rooms/workflow-model';

const input={sessionId:'session',roundId:'handoff-0',connectionId:'connection',model:'model',messages:[]};
const exit={status:'succeeded',output:{message:{content:'done'}}};
const task={program:{kind:'llm.chat'},input,exit,effects:{}};

function fixture(tasks:unknown[]) {
    const db={admitModel:vi.fn(()=> 'settled'),reserveBudget:vi.fn()};
    const session={submit:vi.fn(),listTasks:vi.fn(async()=>tasks)};
    const authorize=vi.fn(async()=>{});
    const exchange={db,row:{invocationId:'invocation'},provider:'provider'};
    const read=()=>workflowModelExit(session as unknown as Parameters<typeof workflowModelExit>[0],
        exchange as unknown as Parameters<typeof workflowModelExit>[1],input,20,authorize,'handoff');
    return {db,session,authorize,read};
}

it('reads a settled model task without submitting or billing the call again',async()=>{
    const {read,session,db,authorize}=fixture([task]);
    expect(await read()).toEqual(exit);
    expect(authorize).toHaveBeenCalledOnce();
    expect(db.reserveBudget).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
});

it('never grants a new call when the settled task is absent, ambiguous, stale or unfinished',async()=>{
    for (const records of [[],[task,task],[{...task,exit:undefined}],[{...task,input:{...input,model:'changed'}}]]) {
        const {read,session}=fixture(records);
        await expect(read()).rejects.toThrow('ROOM_MODEL_UNVERIFIED');
        expect(session.submit).not.toHaveBeenCalled();
    }
});

it('reserves closing funds only for handoff and releases rejected quotes before dispatch',async()=>{
    for (const kind of ['handoff','clarification'] as const) {
        const row={rootRunId:'root',invocationId:'invocation'};
        const db={admitModel:()=>true,reserveBudget:vi.fn(()=>{throw new Error('BUDGET_EXCEEDED');}),releaseModel:vi.fn()};
        const session={submit:vi.fn()};
        const exchange={db,row,provider:'provider'};
        await expect(workflowModelExit(session as unknown as Parameters<typeof workflowModelExit>[0],
            exchange as unknown as Parameters<typeof workflowModelExit>[1],input,20,async()=>{},kind)).rejects.toThrow('BUDGET_EXCEEDED');
        expect(db.reserveBudget).toHaveBeenCalledExactlyOnceWith(input.roundId,'root',20,row,
            kind==='handoff',kind==='handoff'?'handoff':'ordinary');
        expect(db.releaseModel).toHaveBeenCalledExactlyOnceWith(input.roundId,'undispatched');
        expect(session.submit).not.toHaveBeenCalled();
    }
});
