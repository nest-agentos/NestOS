import {expect,it,vi} from 'vitest';
import type {RuntimeVerificationRequest} from '@nestos/app-contracts/services';
import {verifyProjectBatch} from './index';

const request:RuntimeVerificationRequest={
    operationId:'verify',serviceId:'service',version:'release',sourceCommit:'revision',
    project:{serverId:'server',serverProjectId:'project',principalId:'owner',alias:'app',root:'/project'},
    checks:[
        {id:'direct',instructions:'Private project context',caseIds:['feature']},
        {id:'historical',instructions:'Older project context'},
    ],
};

it('verifies structured selections and historical bindings without a decision or software adapter',async()=>{
    const verifyBatch=vi.fn(async()=>['health','feature'].map(id=>({id,outcome:'passed' as const,evidence:'Observed'})));
    const selectCases=vi.fn(()=>[]);
    const signal=new AbortController().signal;
    const results=await verifyProjectBatch({
        verificationSuite:async()=>({revision:'catalogue-v1',cases:[{id:'health',kind:'baseline'},{id:'feature',kind:'check'}],
            bindings:{historical:['feature']}}),verifyBatch,
    },request,signal,selectCases);
    expect(selectCases).toHaveBeenCalledTimes(1);
    expect(verifyBatch).toHaveBeenCalledExactlyOnceWith({...request,suiteRevision:'catalogue-v1',
        checks:[{id:'health',instructions:''},{id:'feature',instructions:''}]},{signal});
    expect(results.map(({id,outcome})=>[id,outcome])).toEqual([['direct','passed'],['historical','passed']]);
});

it('keeps every check manual when the deployment has no registered runner',async()=>{
    const verificationSuite=vi.fn();
    const results=await verifyProjectBatch({verificationSuite},request,new AbortController().signal);
    expect(verificationSuite).not.toHaveBeenCalled();
    expect(results.map(({outcome,code})=>[outcome,code])).toEqual(request.checks.map(()=>['manual','BATCH_VERIFICATION_RUNNER_UNAVAILABLE']));
});

it.each(['manual','retry'] as const)('retries environment failures reported as %s and retains their cause',async outcome=>{
    const results=await verifyProjectBatch({
        verificationSuite:async()=>({cases:[{id:'health',kind:'baseline'},{id:'feature',kind:'check'}],
            bindings:{historical:['feature']}}),
        verifyBatch:async()=>[{id:'health',outcome:'passed',evidence:'Version matched'},
            {id:'feature',outcome,code:'VERIFICATION_TEST_TIMED_OUT',evidence:'Test timed out after 75s'}],
    },request,new AbortController().signal);
    expect(results).toHaveLength(2);
    for(const result of results) expect(result).toMatchObject({
        outcome:'retry',code:'BATCH_VERIFICATION_TEST_ENVIRONMENT',
        cases:[{id:'health',outcome:'passed'},{id:'feature',outcome,code:'VERIFICATION_TEST_TIMED_OUT'}],
    });
});
