import {expect,it,vi} from 'vitest';
import type {RuntimeVerificationRequest,RuntimeVerificationSuite,RuntimeVerificationResult} from '@nestos/app-contracts/services';
import {verifySoftwareBatch} from './batch-acceptance';

const signal=new AbortController().signal;
const target={operationId:'batch',serviceId:'web',version:'1',sourceCommit:'a'.repeat(40),
    project:{alias:'repo',root:'/repo',serverId:'server',serverProjectId:'repo',principalId:'owner'}};
const suite:RuntimeVerificationSuite={cases:[{id:'health',kind:'baseline'},{id:'mobile',kind:'decision'},{id:'review',kind:'manual'}]};

function provider(verificationSuite=suite){
    return {verificationSuite:vi.fn(async()=>verificationSuite),verifyBatch:vi.fn(async(request:RuntimeVerificationRequest):Promise<RuntimeVerificationResult[]>=>
        request.checks.map(({id})=>({id,outcome:'passed',evidence:'fixture'})))};
}
function checks(...instructions:string[]){return instructions.map((text,index)=>({id:'check-'+index,instructions:text}));}

it('runs a shared case once and refuses to treat shared checks as decision coverage',async()=>{
    const tool=provider();
    const receipt=await verifySoftwareBatch(tool,{...target,checks:checks('验收用例：mobile','acceptance-cases: mobile','acceptance-cases: health','no case')},signal);
    expect(tool.verifyBatch).toHaveBeenCalledOnce();
    expect(tool.verifyBatch.mock.calls[0][0].checks.map(row=>row.id)).toEqual(['health','mobile']);
    expect(receipt.map(row=>[row.outcome,row.code])).toEqual([
        ['passed',undefined],['passed',undefined],['manual','BATCH_VERIFICATION_CASES_UNAVAILABLE'],['manual','BATCH_VERIFICATION_CASES_MISSING']]);
});

it('keeps uncovered human cases pending and preserves evidence from the runnable subset',async()=>{
    const tool=provider({...suite,bindings:{'check-1':['mobile']}});
    const receipt=await verifySoftwareBatch(tool,{...target,checks:checks('acceptance-cases: mobile, review','legacy without a declaration')},signal);
    expect(receipt[0]).toMatchObject({outcome:'manual',code:'BATCH_VERIFICATION_MANUAL_CASES',evidence:expect.stringContaining('mobile [passed]')});
    expect(receipt[1].outcome).toBe('passed');
});

it('does not authorize repairs on a failed baseline, incomplete receipt or unattributed failure',async()=>{
    const tool=provider(),request={...target,checks:checks('acceptance-cases: mobile')};
    tool.verifyBatch.mockResolvedValueOnce([{id:'health',outcome:'failed',evidence:'no service',finding:'down'}]);
    expect((await verifySoftwareBatch(tool,request,signal))[0]).toMatchObject({outcome:'retry',code:'BATCH_VERIFICATION_BASELINE_INCOMPLETE'});
    tool.verifyBatch.mockResolvedValueOnce([{id:'health',outcome:'passed',evidence:'live'}]);
    expect((await verifySoftwareBatch(tool,request,signal))[0].outcome).toBe('retry');
    tool.verifyBatch.mockResolvedValueOnce([{id:'health',outcome:'passed',evidence:'live'},{id:'mobile',outcome:'failed',evidence:'unclear'}]);
    expect((await verifySoftwareBatch(tool,request,signal))[0]).toMatchObject({outcome:'manual',code:'BATCH_VERIFICATION_UNATTRIBUTED_FAILURE'});
    tool.verifyBatch.mockResolvedValueOnce([{id:'health',outcome:'passed',evidence:'live'},
        {id:'mobile',outcome:'retry',code:'EACCES',evidence:'denied'}]);
    expect((await verifySoftwareBatch(tool,request,signal))[0]).toMatchObject({outcome:'manual',code:'BATCH_VERIFICATION_PERMISSION_DENIED'});
});
