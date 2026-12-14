// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import type {ScopedPersistenceStore,StudyCard} from '@nestos/mdxeditor';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {questionTutor} from '../src/browser/question-tutor';
import {figures,visionTarget,type TutorHost} from '../src/browser/tutor-session';

afterEach(()=>{vi.restoreAllMocks();document.body.replaceChildren();});
function fixture(){
    const records=new Map<string,unknown>(),store={get:async(key:string)=>records.get(key),
        set:async(key:string,value:unknown)=>{records.set(key,value);}} as ScopedPersistenceStore;
    const rounds=new Map<string,unknown>();
    const draft=vi.fn(async({sessionId})=>sessionId);
    const generate=vi.fn(async({operationId})=>{
        rounds.set(operationId,{status:'completed',text:'Explanation'});
        return 'Explanation';
    });
    const backend={createSessionDraft:draft,generateText:generate,sessionResponse:async(_:string,q:{operationId:string})=>rounds.get(q.operationId)};
    const bind=questionTutor(backend as unknown as ApplicationBackend,{} as TutorHost);
    const confirm=vi.spyOn(window,'confirm').mockReturnValue(true);
    function render(question:string,id='abc'){
        const root=document.createElement('div');
        const card={document:'/dev/test.md',block:{question,id,number:'2',answer:'42',explanation:'',student:'private',source:'paper.pdf'}} as StudyCard;
        bind(root,card,store,new AbortController().signal);
        const button=root.querySelector('button')!;
        button.click();
        return {root,done:()=>vi.waitFor(()=>expect(button.disabled).toBe(false))};
    }
    return {draft,generate,confirm,render,records};
}
it('restores one round per question, reusing the session after edits and isolating other cards',async()=>{
    const {render,draft,generate}=fixture();
    await render('First').done();await render('First').done();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0]).toMatchObject({source:expect.not.stringMatching(/private|paper.pdf/),prompt:expect.stringContaining('知识点')});
    await render('Revised').done();await render('Other','def').done();
    const [a,b,c]=draft.mock.calls.map(call=>call[0]);
    expect(a).toMatchObject({folderSegments:['学习'],sessionId:expect.stringMatching(/^node-.{26}$/)});
    expect(b.sessionId).toBe(a.sessionId);expect(c.sessionId).not.toBe(a.sessionId);
    expect(generate.mock.calls[0]![0].operationId).not.toBe(generate.mock.calls[1]![0].operationId);
});
it('leaves no session or record when cancelled or a figure cannot be read',async()=>{
    const {render,records,draft,confirm}=fixture();
    confirm.mockReturnValueOnce(false);
    await render('First').done();await render('![figure](@asset/a.png)').done();
    expect(records.size).toBe(0);expect(draft).not.toHaveBeenCalled();
});
it('reads only local image data and detects changed pixels',async()=>{
    const read=vi.fn(async()=>new Uint8Array([1,2]).buffer),signal=new AbortController().signal;
    const [first]=await figures(['@asset/a.png'],{read},signal);
    expect(first!.file.type).toBe('image/png');
    read.mockResolvedValueOnce(new Uint8Array([3]).buffer);
    const [next]=await figures(['@asset/a.png'],{read},signal);
    expect(next!.digest).not.toBe(first!.digest);
    await expect(figures(['https://example.org/a.png'],{read},signal)).rejects.toMatchObject({code:'TUTOR_IMAGE_MISSING'});
    expect(read).toHaveBeenCalledTimes(2);
});
it('only uses vision models configured on the default connection',async()=>{
    const agentService={getDefaultConnection:async()=>({id:'c',model:'text',tiers:{standard:'text',optimal:'v'}}),
        getProvider:()=>({models:[{id:'text'},{id:'v',supportsVision:true}]})};
    const host={services:{agentService}} as unknown as TutorHost;
    expect(await visionTarget(host)).toEqual({connectionId:'c',modelName:'v'});
    agentService.getProvider=()=>({models:[{id:'text'}]});
    await expect(visionTarget(host)).rejects.toMatchObject({code:'TUTOR_VISION_REQUIRED'});
});
