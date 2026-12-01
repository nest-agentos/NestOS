import {expect,it,vi} from 'vitest';
import type {HarnessClient,HarnessSlashCommand} from '@nestos/cells-driver';
import {withProjectHarnessVerification} from '../src/projects/harness-verification';

const project={serverId:'node',serverProjectId:'repo',principalId:'owner',alias:'src',root:'/'};
const target={operationId:'batch-1',serviceId:'web',version:'release-1',sourceCommit:'a'.repeat(40),project};
const action:HarnessSlashCommand={id:'verify-1',revision:'r1',name:'project:verify',kind:'action',execution:'serial',description:''};
const mount={...project,mountId:'binding',at:'/',authorization:{principalId:project.principalId}};
const suite={revision:'tests-1',cases:[{id:'page',kind:'check'}]};
const results=[{id:'page',outcome:'passed',evidence:'Route rendered on release-1'}];

function fixture() {
    const journal=new Map<string,unknown>();
    const command=vi.fn(async(_profile:string,_session:string,_command:string,raw:string,_options:unknown)=>{
        const request=JSON.parse(raw);
        return {status:'completed',output:JSON.stringify({...target,suiteRevision:request.suiteRevision,result:request.action==='suite'?suite:results})};
    });
    const create=vi.fn(async()=>({session:{id:'dedicated-session'}}));
    const commandCatalog=vi.fn(async()=>({commands:[action],observation:{complete:true}}));
    const operation=vi.fn();
    const close=vi.fn(async()=>{});
    const profiles=vi.fn(async()=>({epoch:'epoch',profiles:['first','configured'].map(id=>({
        id,contextId:id,projectRuntime:true,capabilities:{create:true},workspaces:[{id:'repo'}],
    }))}));
    const projectHarness=vi.fn(async()=>({create,commandCatalog,command,close,profiles,operation}) as unknown as HarnessClient);
    const ports={remote:{list:()=>[mount] as never,projectHarness},journal:{
        get:async<T>(key:string)=>journal.get(key) as T|undefined,
        update:async<T>(key:string,change:(old:T|undefined)=>T)=>{const next=change(journal.get(key) as T|undefined);journal.set(key,next);return next;},
    }};
    return {ports,command,create,commandCatalog,operation,close,projectHarness};
}
const signal=new AbortController().signal;

it('runs only registered cases in a dedicated session of the selected remote project',async()=>{
    const f=fixture();
    const batch={...target,checks:[{id:'decision-check',instructions:'private decision body'}]};
    const result=await withProjectHarnessVerification(f.ports,'project-on-node',batch,'configured',signal,async provider=>{
        expect(await provider!.verificationSuite(target)).toEqual(suite);
        return provider!.verifyBatch({...target,suiteRevision:suite.revision,checks:[{id:'page',instructions:'private decision body'}]});
    });
    expect(result).toEqual(results);
    expect(f.projectHarness).toHaveBeenCalledWith('project-on-node',expect.objectContaining({signal}));
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.create).toHaveBeenCalledWith('configured','repo',expect.objectContaining({epoch:'epoch',requestId:expect.stringMatching(/^verify-session-/)}));
    const calls=f.command.mock.calls;
    expect(JSON.parse(calls[0][3])).not.toHaveProperty('caseIds');
    expect(calls[1].slice(0,3)).toEqual(['configured','dedicated-session','project:verify']);
    expect(JSON.parse(calls[1][3])).toEqual({schema:1,action:'batch',operationId:target.operationId,serviceId:'web',
        version:target.version,sourceCommit:target.sourceCommit,suiteRevision:suite.revision,caseIds:['page']});
    expect(calls[1][4]).toMatchObject({expectedCommand:{id:action.id,revision:action.revision}});
    expect(f.close).toHaveBeenCalledOnce();
});

it('rejects the wrong project before opening a Harness and reports a missing registered action',async()=>{
    const f=fixture();
    await expect(withProjectHarnessVerification(f.ports,'project-on-node',{...target,project:{...project,serverProjectId:'other'}},undefined,signal,vi.fn()))
        .rejects.toMatchObject({code:'SERVICE_PROJECT_BINDING_CHANGED'});
    expect(f.projectHarness).not.toHaveBeenCalled();
    f.commandCatalog.mockResolvedValueOnce({commands:[],observation:{complete:true}});
    await expect(withProjectHarnessVerification(f.ports,'project-on-node',target,undefined,signal,async provider=>provider)).resolves.toBeUndefined();
    expect(f.command).not.toHaveBeenCalled();
});

it('recovers a lost command receipt using the original request and rejects an unrelated deployment receipt',async()=>{
    const f=fixture();
    f.command.mockRejectedValueOnce(Object.assign(new Error(),{outcome:'unknown'}));
    f.operation.mockResolvedValueOnce({outcome:'committed',result:{status:'completed',output:JSON.stringify({...target,result:suite})}});
    await expect(withProjectHarnessVerification(f.ports,'project-on-node',target,undefined,signal,provider=>provider!.verificationSuite(target))).resolves.toEqual(suite);
    const requestId=(f.command.mock.calls[0][4] as {requestId:string}).requestId;
    expect(f.operation).toHaveBeenCalledWith('first',requestId,expect.objectContaining({epoch:'epoch'}));
    f.operation.mockResolvedValueOnce({outcome:'committed',result:{session:{id:'dedicated-session'}}});
    f.operation.mockResolvedValueOnce({outcome:'committed',result:{status:'completed',output:JSON.stringify({...target,version:'old',result:suite})}});
    await expect(withProjectHarnessVerification(f.ports,'project-on-node',target,undefined,signal,provider=>provider!.verificationSuite(target)))
        .rejects.toMatchObject({code:'BATCH_VERIFICATION_RECEIPT_INVALID'});
    expect(f.command).toHaveBeenCalledOnce();
    expect(f.create).toHaveBeenCalledOnce();
});
