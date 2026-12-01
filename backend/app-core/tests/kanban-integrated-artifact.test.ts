import {expect,it,vi} from 'vitest';
import {integratedArtifactSnapshot} from '../src/presets/kanban-integrated-artifact';

vi.mock('../src/presets/kanban-development-workspace',()=>({developmentWorkspace:(_remote:unknown,_provider:unknown,_project:string,run:Function)=>run({})}));
const git=vi.hoisted(()=>vi.fn());
vi.mock('@nestos/git-delivery/repositories',()=>({gitWorkspace:git}));

const target='a'.repeat(40),head='b'.repeat(40),later='c'.repeat(40);
const scope={schema:1,id:'scope',boardId:'board',ownerId:'manager',projectId:'project',contributors:[{itemId:'task',dispatchId:'dispatch',worktreeId:'worktree'}]};
const source={itemId:'task',dispatchId:'dispatch',snapshot:{sourceVersion:'input',context:{worktreeId:'worktree'}}};
const merge={id:'merge',action:'merge',boardId:'board',itemId:'manager',scopeId:'scope',phase:'settled',state:'succeeded',result:{targetHead:target},
    snapshot:{sourceVersion:'frozen',context:{targetBranch:'main',management:{...scope,scopeId:'scope',schema:'nestos.kanban.management-batch/1',sources:[source]}}}};

function fixture(){
    const entries=new Map<string,unknown>([
        ['worktree-cleanup:worktree',{phase:'cleaned',boardId:'board',itemId:'task'}],
        ['management-integrated:["board","manager","dispatch"]',{operationId:'merge',scopeId:'scope',sourceVersion:'input',targetHead:target}],
        ['review-operation:merge',merge],
    ]);
    const workflow={dispatches:{first:{id:'dispatch',itemId:'task',attempt:1,outcome:'accepted'}}};
    let ref=head,contains=true;
    const ports={journal:{get:async(key:string)=>entries.get(key),getMany:async(keys:string[])=>keys.map(key=>entries.get(key))},
        service:{workflow:async()=>workflow,item:async()=>({item:{id:'task',status:'completed'}})}};
    git.mockImplementation(async(_process,_directory,args)=>({code:args[0]==='merge-base'&&!contains?1:0,
        stdout:args[0]==='rev-parse'?ref:'refs/heads/main'}));
    return {entries,workflow,run:(basis?:Parameters<typeof integratedArtifactSnapshot>[2])=>integratedArtifactSnapshot(ports as never,scope as never,basis),
        changeHead:(value:string)=>{ref=value;},rewrite:()=>{contains=false;}};
}

it('binds a replacement build to a clean artifact candidate that contains the verified merge',async()=>{
    const f=fixture(),snapshot=await f.run();
    expect(snapshot).toMatchObject({sourceVersion:'frozen',targetVersion:head,context:{integratedArtifact:{operationId:'merge'}}});
    f.changeHead(later);
    expect(await f.run(snapshot)).toEqual(snapshot);
    expect((await f.run())?.targetVersion).toBe(later);
    f.rewrite();
    await expect(f.run(snapshot)).rejects.toMatchObject({code:'OPERATION_RESULT_TARGET_REWRITTEN'});
});

it('requires a cleanup receipt, a settled merge and the same contributor dispatch',async()=>{
    const f=fixture();
    const cleanup=f.entries.get('worktree-cleanup:worktree');
    f.entries.delete('worktree-cleanup:worktree');
    expect(await f.run()).toBeUndefined();
    f.entries.set('worktree-cleanup:worktree',cleanup);
    f.entries.set('review-operation:merge',{...merge,state:'unknown'});
    await expect(f.run()).rejects.toMatchObject({code:'OPERATION_INTEGRATION_RECEIPT_REQUIRED'});
    f.entries.set('review-operation:merge',merge);
    f.workflow.dispatches.first.id='new-dispatch';
    await expect(f.run()).rejects.toMatchObject({code:'OPERATION_SCOPE_CHANGED'});
});
