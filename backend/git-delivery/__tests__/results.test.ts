import {expect,it} from 'vitest';
import {normalizeGitConflictIds,validateOperationResult} from '../src/results';
import type {GitOperationReceiptScope} from '../src/contracts';
import {combineGitSnapshots} from '../src/snapshot';
const scope:GitOperationReceiptScope={id:'operation',action:'deploy',requireStatus:true,expectedVersion:'release-1',snapshot:{sourceVersion:'source',targetVersion:'target'}};
const receipt={schema:'nestos.kanban.operation-result/1',operationId:'operation',sourceVersion:'source',targetVersion:'target',status:'succeeded',version:'release-1'};
it('keeps analysis valid across unrelated target worktree edits while fencing source, target and branch',()=>{
    const snapshot={version:'unchanged',sourceVersion:'source',targetVersion:'target',context:{targetBranch:'main',targetWorktree:{statusDigest:'before'}}};
    const combine=(value:typeof snapshot)=>combineGitSnapshots([{identity:['task','attempt'],snapshot:value}]);
    const before=combine(snapshot);
    const actual=combine({...snapshot,context:{...snapshot.context,targetWorktree:{statusDigest:'after'}}});
    expect(actual.version).toBe(before.version);
    expect(actual.context.targetWorktree).toEqual({statusDigest:'after'});
    expect(combine({...snapshot,sourceVersion:'new-source'}).version).not.toBe(before.version);
    expect(combine({...snapshot,targetVersion:'new-target'}).version).not.toBe(before.version);
    expect(combine({...snapshot,context:{...snapshot.context,targetBranch:'other'}}).version).not.toBe(before.version);
});
it('requires frozen identity and version before accepting a successful receipt',()=>{
    expect(()=>validateOperationResult(scope,receipt)).not.toThrow();
    expect(()=>validateOperationResult(scope,{...receipt,targetVersion:'changed'})).toThrow('OPERATION_RESULT_SCOPE_MISMATCH');
    expect(()=>validateOperationResult(scope,{...receipt,version:'release-2'})).toThrow('OPERATION_RESULT_VERSION_MISMATCH');
    expect(()=>validateOperationResult(scope,{...receipt,status:undefined})).toThrow('OPERATION_RESULT_INVALID');
});

it('normalizes path-shaped conflict IDs without changing paths or accepting duplicate choices',()=>{
    const conflict={id:'module/src/file.ts',path:'module/src/file.ts',reason:'Both modified',options:[{id:'custom',label:'Combine'}],
        resolution:{choice:'custom',evidence:'Both edits are needed'}};
    const job={...scope,action:'analyze'};
    const plan={sourceVersion:'source',targetVersion:'target',summary:'Combine changes',conflicts:[conflict]};
    const normalized=normalizeGitConflictIds(plan);
    expect(normalized).toMatchObject({conflicts:[{...conflict,id:expect.stringMatching(/^path-[a-f0-9]{64}$/)}]});
    expect(normalizeGitConflictIds(plan)).toEqual(normalized);
    expect(()=>validateOperationResult(job,normalized)).not.toThrow();
    expect(()=>validateOperationResult(job,normalizeGitConflictIds({...plan,conflicts:[conflict,conflict]}))).toThrow('MERGE_PLAN_CONFLICT_INVALID');
});
it('retains structured blocked evidence and rejects ambiguous conflict choices',()=>{
    const blocked={...receipt,status:'blocked',summary:'Needs user decision'};
    try{validateOperationResult(scope,blocked);throw new Error('Expected blocked receipt');}
    catch(error){expect(error).toMatchObject({code:'OPERATION_RESULT_AGENT_BLOCKED',result:blocked});}
    expect(()=>validateOperationResult({...scope,action:'analyze'},{sourceVersion:'source',targetVersion:'target',summary:'Choose',conflicts:[
        {id:'conflict',path:'file',reason:'Both modified',options:[{id:'one',label:'One'},{id:'one',label:'Duplicate'}]}
    ]})).toThrow('MERGE_PLAN_OPTION_INVALID');
});
