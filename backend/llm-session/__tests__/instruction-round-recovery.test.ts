import {afterEach,expect,it,vi} from 'vitest';
import {recoverInstructionRound} from '../src/session/instruction-round-recovery';
import {createSessionHost} from '../src/utils/host-ports';
import {createSessionSubmission,recoverSubmissionHistory} from '../src/session/submission-execution';
const log=vi.hoisted(()=>({setAssistantInRound:vi.fn(async()=>{}),setConversationStatus:vi.fn(async()=>{})}));
vi.mock('../src/persistence/round-log',()=>({RoundLog:class {static hasEffectiveAssistant(){return false;}setAssistantInRound=log.setAssistantInRound;setConversationStatus=log.setConversationStatus;}}));
afterEach(()=>vi.clearAllMocks());
function fixture(){const task={id:'t',sessionId:'s',rootTaskId:'t',effects:{},status:'succeeded',phase:'done',exit:{status:'succeeded',output:{message:{role:'assistant',content:'actual result'}}},activeOperations:[],labels:{roundId:'r',invocationId:'original'},program:{kind:'chat'}};const snapshot={tasks:[task]};const kernel={task:async()=>task,inspectSession:async()=>({snapshot:async()=>snapshot})};const round={id:'r',sessionId:'s',status:'running',executions:[{role:'primary',taskId:'t',invocation:{invocationId:'original'}}]};return {task,snapshot,kernel,round,run:()=>recoverInstructionRound(kernel as never,{} as never,round as never,createSessionHost())};}
it('repairs history only from the exact terminal task without invoking execution',async()=>{const f=fixture();expect(await f.run()).toBe('completed');expect(log.setAssistantInRound).toHaveBeenCalledWith('r',expect.objectContaining({assistantMessages:[{role:'assistant',content:'actual result'}]}));});
it('waits for unsettled descendants and refuses mismatched execution identities',async()=>{const f=fixture();f.snapshot.tasks.push({...f.task,id:'child',phase:'running',exit:undefined} as never);expect(await f.run()).toBe('running');expect(log.setAssistantInRound).not.toHaveBeenCalled();f.task.labels.invocationId='other';await expect(f.run()).rejects.toMatchObject({code:'QUEUE_HISTORY_EXECUTION_CONFLICT'});});
it('preserves failure as failure and never manufactures assistant success',async()=>{const f=fixture();f.task.exit={status:'failed',error:{message:'real failure'}} as never;expect(await f.run()).toBe('failed');expect(log.setAssistantInRound).not.toHaveBeenCalled();expect(log.setConversationStatus).toHaveBeenCalledWith('r','failed','real failure',undefined);});
it('does not treat a cancelled exit as settled while external cleanup remains pending', async () => {
    const f = fixture(); f.task.exit = {status: 'cancelled'} as never;
    f.task.effects = {harness: {status: 'cancelled', cleanupPending: true}} as never;
    expect(await f.run()).toBe('running'); expect(log.setConversationStatus).not.toHaveBeenCalled();
});

it('recovers a committed submission from its exact terminal task without resending it',async()=>{
    const f=fixture(),request={expectedSessionId:'s',expectedBranch:'main',submission:{id:'r'}};
    const readDocument=async()=>JSON.stringify({...f.round,submission:request.submission});
    const repository={readDocument,getManifest:vi.fn(async()=>({currentBranch:'other'}))};
    const execute=vi.fn(),logger=vi.fn(),contexts={open:async()=>({commandBus:{execute},dispose:async()=>{}})};
    const port=createSessionSubmission({repository,contexts,kernel:f.kernel as never,
        recoverHistory:recoverSubmissionHistory(repository as never,logger)});
    await expect(port.inspect(request as never)).rejects.toMatchObject({code:'SUBMISSION_HISTORY_CONFLICT'});
    expect(log.setAssistantInRound).not.toHaveBeenCalled();
    repository.getManifest.mockResolvedValue({currentBranch:'main'});
    expect(await port.inspect(request as never)).toMatchObject({outcome:'succeeded'});
    expect(log.setAssistantInRound).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(expect.objectContaining({operationId:'r',stage:'terminal-submission',result:'success'}));
});

it('distinguishes settled cancellation from execution failure', async () => {
    const f = fixture(); f.task.exit = {status: 'cancelled'} as never;
    expect(await f.run()).toBe('cancelled');
});
