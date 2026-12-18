// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {renderDiff} from '../src/kanban/goal-diff';
import {mountGoalTool} from '../src/kanban/goal-tools';
const patch=['--- a/foo','+++ b/foo','@@ -4 +7 @@','-old','+<script>','@@ -9 +15 @@',' tail','--- a/bar','+++ b/bar','@@ -0,0 +1,300 @@',...Array(300).fill('+added')].join('\n');
it('switches hunks and files without rendering markup or mounting every row',()=>{
    const el=document.createElement('div');
    renderDiff(el,patch);
    expect(el.querySelector('script')).toBeNull();
    expect(el.textContent).toContain('<script>');
    const [file,hunk,mode]=el.querySelectorAll('select');
    const change=(select:HTMLSelectElement,index:number)=>{select.selectedIndex=index;select.dispatchEvent(new Event('change'));};
    change(mode!,1);
    expect(el.querySelectorAll('tr:first-child td')).toHaveLength(4);
    change(hunk!,1);expect(el.textContent).toContain('tail');
    change(file!,1);expect(el.querySelectorAll('tr')).toHaveLength(250);
    el.querySelector('button')!.click();expect(el.querySelectorAll('tr')).toHaveLength(300);
    change(mode!,2);expect(el.querySelector('pre')?.textContent).toBe(patch);
});
it('respects the source branch and loads only a selected artifact',async()=>{
    const readArtifact=vi.fn(async()=>patch),read=vi.fn(async()=>({artifacts:[{id:'version',kind:'diff',name:'patch'}]}));
    const el=document.createElement('div'),controller=new AbortController();
    const record={externalRefs:[{system:'nestos-session-blackboard',id:'test',revision:'{"id":"test","branch":"pinned"}'}]};
    const release=await mountGoalTool({backend:{blackboard:{read,readArtifact}}} as any,el,'artifacts',undefined,record as any,controller.signal,'board');
    await vi.waitFor(()=>expect(read).toHaveBeenCalledWith('test','pinned'));
    expect(readArtifact).not.toHaveBeenCalled();
    el.querySelector('button')!.click();
    await vi.waitFor(()=>expect(el.querySelector('table')).toBeTruthy());
    expect(readArtifact).toHaveBeenCalledWith({sessionId:'test',branch:'pinned',id:'version'});
    controller.abort();await release();
});
it('opens an existing remote conversation only and releases both owners on hide',async()=>{
    const {remoteSessionPath}=await import('@nestos/app-contracts');
    const close=vi.fn(),destroy=vi.fn(),factory=vi.fn(async()=>({destroy}));
    const read=vi.fn(),readComposerDraft=vi.fn(async()=>({revision:'v'}));
    const projectConversation=vi.fn(async()=>({kind:'codex',close,read,readComposerDraft}));
    const host={createChatFactory:()=>factory,services:{projects:{forFolder:async()=>({path:'/project',project:{id:'project'}}),remoteMounts:{projectConversation}}}};
    const path=remoteSessionPath('/project','profile','existing');
    const record={discussionSessionId:path};
    const controller=new AbortController();
    const release=await mountGoalTool(host as any,document.createElement('div'),'chat',undefined,record as any,controller.signal,'b');
    await vi.waitFor(()=>expect(factory).toHaveBeenCalledTimes(1));
    expect(factory).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({conversationInitial:{deferredMetadata:true,issues:{},draft:{revision:'v'}}}));
    expect(read).toHaveBeenCalledOnce();expect(readComposerDraft).toHaveBeenCalledOnce();
    expect(projectConversation.mock.calls[0]?.slice(0,3)).toEqual(['project','profile','existing']);
    controller.abort();await release();
    expect(close).toHaveBeenCalledTimes(1);expect(destroy).toHaveBeenCalledTimes(1);
});
