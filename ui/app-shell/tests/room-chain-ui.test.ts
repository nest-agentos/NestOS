// @vitest-environment jsdom
import {beforeAll, expect, it, vi} from 'vitest';
import {ensureLocaleDomain, setLocale} from '@nestos/common';
import {RoomChainPage} from '../src/rooms/chain-page';
import type {RoomChainRead, RoomChainReadResult, RoomSettings} from '@nestos/app-contracts/services';

beforeAll(async () => {await ensureLocaleDomain('room');});

it('finds both sources and requires the confirmed roster before submitting', async () => {
    setLocale('zh-CN');
    const settings: RoomSettings = {title: 'Review', rules: '', maxTurns: 4, tokenBudget: 20_000,
        members: [{alias: 'qa', displayName: '核对成员', role: 'moderator', instructions: '查验输入', target: {kind: 'connection', id: 'model'}}]};
    const read = vi.fn(async (request: RoomChainRead): Promise<RoomChainReadResult> => {
        if (request.kind === 'list') return {kind: 'list', runs: []};
        return {kind: 'preview', confirmation: {digest: 'confirmed', stages: [
            {title: '来源蜂群', settings, checkpoint: false, targets: [{name: '模型连接', model: '模型 A'}]},
            {title: '核查讨论组', settings, checkpoint: true, targets: [{name: '模型连接', model: '模型 A'}]},
        ]}};
    });
    const change = vi.fn(async () => ({id: 'run', title: '审核', updatedAt: 1, admitted: true, stages: []}));
    const open = vi.fn(async () => {});
    const page = new RoomChainPage({projectId: 'local', title() {}, open, backend: {
        roomChains: read, changeRoomChain: change, listRooms: async () => [{id: 'room', title: '来源蜂群'}],
        roomTargets: async () => [{kind: 'connection', id: 'model', name: '模型连接', defaultModelId: 'model-v1'}],
        discussionGroups: async () => ({kind: 'catalog', entries: [{id: 'group', revision: 3,
            group: {name: '核查讨论组', roles: [{alias: 'qa', displayName: '预设核对员', role: 'moderator', instructions: '查验输入'}], settings}}]}),
        readRoom: async () => {throw new Error('unexpected discussion read');},
    }});
    const panel = document.createElement('div');
    document.body.append(panel);
    const button = (title: string) => [...panel.querySelectorAll('button')].find(row => row.textContent === title)!;
    try {
        await page.mount(panel);
        button('新建编排').click();
        await vi.waitFor(() => expect(panel.querySelector('form')).not.toBeNull());
        panel.querySelector('input')!.value = '审核';
        panel.querySelector('textarea')!.value = '输入材料';
        const fields = [...panel.querySelectorAll('fieldset')];
        fields.forEach((field, index) => {
            const search = field.querySelector<HTMLInputElement>('input[type=search]')!, select = field.querySelector('select')!;
            search.value = index ? '核查' : '来源';
            search.dispatchEvent(new Event('input'));
            expect(select.options).toHaveLength(2);
            select.selectedIndex = 1; select.dispatchEvent(new Event('change'));
        });
        expect(fields[1]!.querySelector('.room-chain-roster')?.textContent).toBe('预设核对员 · 主持人');
        (fields[1]!.querySelector('input[type=checkbox]') as HTMLInputElement).click();
        button('核对各阶段成员').click();
        await vi.waitFor(() => expect(panel.textContent).toContain('核对成员 · 主持人 · 模型连接 · 模型 A'));
        expect(change).not.toHaveBeenCalled();
        expect(read.mock.calls.at(-1)?.[0]).toMatchObject({plan: {stages: [
            {source: {kind: 'room', id: 'room'}}, {source: {kind: 'group', id: 'group', revision: 3}, checkpoint: true,
                members: [{alias: 'qa', displayName: '预设核对员', role: 'moderator', target: {kind: 'connection', id: 'model'}, instructions: '查验输入'}]},
        ]}});
        button('确认所有成员并开始').click();
        await vi.waitFor(() => expect(open).toHaveBeenCalledWith('run'));
        expect(change).toHaveBeenCalledWith(expect.objectContaining({kind: 'start', digest: 'confirmed'}));
    } finally {await page.destroy(); panel.remove();}
});

it('keeps a checkpoint draft across reconnect and submits the digest from its reviewed roster',async()=>{
    setLocale('zh-CN');
    const settings:RoomSettings={title:'核查组',rules:'',maxTurns:2,tokenBudget:12000,members:[{
        alias:'qa',displayName:'审查员',instructions:'核验数据',role:'moderator',target:{kind:'connection',id:'test'},modelId:'model-a'}]};
    const node={nodeId:'stage-1',dependsOn:[],onSignal:[],executor:{nodeKind:'swarm_room' as const,settings,fallbackModels:[]}};
    const plan={title:'年度审核',policy:{maxDepth:1,maxConcurrency:1,rootTokenBudget:20000,wallClockTimeoutMs:20000,approvalTimeoutMs:2000},nodes:[node]};
    const row={runId:'run',branchId:'branch',rootRunId:'run',nodeId:node.nodeId,invocationId:'inv',attemptSeq:1,
        pinnedEntryIds:[],pinnedSnapshotIds:[],reviewSnapshotId:'snapshot',status:'waiting_approval' as const};
    const readBranch=vi.fn(async()=>({branch:{runId:'run',branchId:'branch',rootRunId:'run'},plan,invocations:[row],
        snapshots:[],confirmDigest:'old',budget:{limit:20000,spent:50,reserved:0}}));
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    const previewRevision=vi.fn<Api['previewRevision']>(async request=>({confirmDigest:'revised',resolvedPlan:{...plan,
        nodes:[{...node,executor:request.revision.replacements[0]!.executor}]}}));
    const readSource=vi.fn<Api['readSource']>(async()=>({startLine:2,totalLines:2,lines:['核查指标']}));
    const provenance={...row,authorId:'qa',authorType:'agent' as const,createdAt:'2026-12-07T00:00:00Z'};
    const claim={entryId:'claim',kind:'claim' as const,status:'disputed' as const,title:'金额分歧',body:'待复核',citations:['ev'],citationLines:[{entryId:'ev',blobSha:'blob',startLine:2,endLine:2}],provenance};
    const evidence={entryId:'ev',kind:'evidence' as const,status:'active' as const,title:'账簿',body:'证据摘要',citations:[],
        provenance:{...provenance,sourceBlobShas:['blob']}};
    const readSnapshot=vi.fn<Api['readSnapshot']>(async request=>({entries:request.snapshotId==='snapshot'?[claim]:[evidence],
        comparisonSnapshotIds:[],diff:{added:['claim'],modified:[],removed:[],overturned:[],deadEnds:[]},
        citations:[{entryId:'ev',snapshotId:'origin',title:'账簿'}]}));
    const change=vi.fn<Api['change']>(async request=>({...request}));
    const page=new RoomChainPage({projectId:'root',chainId:'run',branchId:'branch',title(){},async open(){},backend:{
        roomChains:vi.fn(),changeRoomChain:vi.fn(),listRooms:vi.fn(),readRoom:vi.fn(),
        roomTargets:async()=>[{kind:'connection',id:'test',name:'测试模型',defaultModelId:'model-a',models:[{id:'model-a',label:'A',reasoningEfforts:[]}]}],
        roomWorkflows:{inspectSession:vi.fn(),readBranch,previewRevision,change,preview:vi.fn(),readSnapshot,listRuns:vi.fn(),
            listAudit:vi.fn(),readAudit:vi.fn(),readSource,fetchBlobLines:vi.fn(),readEntries:vi.fn()},
    }});
    const panel=document.createElement('div');document.body.append(panel);
    const button=(title:string)=>[...panel.querySelectorAll('button')].find(b=>b.textContent===title)!;
    try {
        await page.mount(panel);
        expect(panel.textContent).toContain('等待批准');
        button('黑板').click();
        await vi.waitFor(()=>expect(panel.textContent).toContain('存在争议'));
        expect(panel.querySelector('details')?.open).toBe(false);
        button('核验证据 · 账簿').click();
        await vi.waitFor(()=>expect(panel.textContent).toContain('2  核查指标'));
        expect(readSource).toHaveBeenCalledWith(expect.objectContaining({blobSha:'blob',snapshotId:'origin',startLine:2,endLine:41}));
        expect(panel.querySelector('mark')?.textContent).toContain('2  核查指标');
        button('编辑成员').click();
        await vi.waitFor(()=>expect(panel.querySelector('textarea')).toBeTruthy());
        const input=panel.querySelector('textarea')!;
        input.value='核验十二月数据';input.dispatchEvent(new Event('input'));input.focus();
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(()=>expect(readBranch).toHaveBeenCalledTimes(2));
        expect(document.activeElement).toBe(input);
        button('重新核对成员').click();
        await vi.waitFor(()=>expect(button('确认新成员配置并继续')).toBeTruthy());
        expect(panel.textContent).toContain('核验十二月数据');
        expect(change).not.toHaveBeenCalled();
        button('确认新成员配置并继续').click();
        await vi.waitFor(()=>expect(change).toHaveBeenCalledTimes(1));
        expect(change.mock.calls[0]![0]).toMatchObject({kind:'approve',confirmDigest:'revised',snapshotId:'snapshot',
            branchId:'branch',planRevision:previewRevision.mock.calls[0]![0].revision});
    } finally {await page.destroy();panel.remove();}
});

it('opens a durable branch from the project index and restores its workbench URL',async()=>{
    const {roomChainPath,roomRoute}=await import('@nestos/app-contracts');
    const {workbenchHash,workbenchUrlResource}=await import('@nestos/app-contracts/routing');
    const runId='6836fc45-f16d-455a-949d-833c052ffd68',branchId='b1313798-b56c-433c-a5ce-f0285e5c2150';
    const open=vi.fn(async()=>{});
    const legacy={id:'older',title:'旧编排',stages:[],admitted:true,updatedAt:1};
    const listRuns=vi.fn(async()=>({runs:[{runId,branchId,title:'审阅流程',createdAt:1}],legacyRuns:[legacy]}));
    const page=new RoomChainPage({projectId:'root',open,title(){},backend:{
        roomChains:async()=>{throw Error('duplicate index read');},
        changeRoomChain:vi.fn(),listRooms:vi.fn(),readRoom:vi.fn(),roomTargets:vi.fn(),
        roomWorkflows:{inspectSession:vi.fn(),listRuns,previewRevision:vi.fn(),preview:vi.fn(),readSnapshot:vi.fn(),readBranch:vi.fn(),change:vi.fn(),
            listAudit:vi.fn(),readAudit:vi.fn(),readSource:vi.fn(),fetchBlobLines:vi.fn(),readEntries:vi.fn()},
    }});
    const panel=document.createElement('div');
    try {
        await page.mount(panel);
        expect(listRuns).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({includeLegacy:true}));
        expect(panel.textContent).toContain('旧编排');
        [...panel.querySelectorAll('button')].find(b=>b.textContent==='审阅流程')!.click();
        await vi.waitFor(()=>expect(open).toHaveBeenCalledWith(runId,branchId));
        const resource=roomChainPath('root',runId,branchId);
        expect(workbenchUrlResource(workbenchHash(resource).slice('#/workbench/'.length))).toBe(resource);
        expect(roomRoute(resource)).toMatchObject({chain:true,chainId:runId,branchId});
    } finally {await page.destroy();}
});

it('reviews paged materials without retyping the input and opens a completed session card',async()=>{
    setLocale('zh-CN');
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    const {mountSessionRunCards}=await import('../src/rooms/session-cards');
    const {sessionRoomChainPath,roomRoute}=await import('@nestos/app-contracts');
    const {workbenchHash,workbenchUrlResource}=await import('@nestos/app-contracts/routing');
    const source={sessionId:'managed',branch:'review/一'},path=sessionRoomChainPath(source.sessionId,source.branch);
    expect(roomRoute(workbenchUrlResource(workbenchHash(path).slice('#/workbench/'.length))!)).toMatchObject({source});
    const cards=[{branchId:'main',runId:'run',title:'复核',status:'completed' as const,summary:'十二月已核验'}];
    const inspectSession=vi.fn<Api['inspectSession']>(async req=>({cards,...(req.after?
        {options:[{key:'file',label:'账簿.pdf',kind:'attachment'}]}:
        {options:[{key:'msg',label:'核验十二月',kind:'user'}],next:'r1'})}));
    const settings:RoomSettings={title:'核查',rules:'',tokenBudget:20000,maxTurns:2,members:[]};
    const preview=vi.fn<Api['preview']>(async()=>({confirmDigest:'checked',resolvedPlan:{title:'复核',policy:{
        maxDepth:1,maxConcurrency:1,rootTokenBudget:20000,wallClockTimeoutMs:10000,approvalTimeoutMs:5000},
        nodes:[{nodeId:'stage',dependsOn:[],onSignal:[],executor:{nodeKind:'swarm_room',settings,fallbackModels:[]}}]}}));
    const change=vi.fn<Api['change']>(async req=>({...req})),open=vi.fn(async()=>{});
    const api:Api={inspectSession,preview,change,listRuns:async()=>({runs:[],legacyRuns:[]}),readBranch:vi.fn(),readSnapshot:vi.fn(),
        readSource:vi.fn(),readEntries:vi.fn(),fetchBlobLines:vi.fn(),listAudit:vi.fn(),readAudit:vi.fn(),previewRevision:vi.fn()};
    const page=new RoomChainPage({source,projectId:'root',open,title(){},backend:{roomWorkflows:api,roomChains:vi.fn(),
        changeRoomChain:vi.fn(),listRooms:async()=>[{id:'room',title:'核查'}],readRoom:vi.fn(),roomTargets:async()=>[]}});
    const panel=document.createElement('section'),dock=document.createElement('section');
    document.body.append(panel,dock);
    const button=(title:string)=>[...panel.querySelectorAll('button')].find(b=>b.textContent===title)!;
    const close=mountSessionRunCards(dock,api,source,open,()=>true);
    try {
        await page.mount(panel);
        expect(inspectSession).not.toHaveBeenCalled();
        dock.querySelector('summary')!.click();
        await vi.waitFor(()=>expect(dock.querySelector('article')).toBeTruthy());
        button('新建编排').click();
        await vi.waitFor(()=>expect(panel.querySelector('form')).toBeTruthy());
        const materials=panel.querySelector('fieldset')!;
        materials.querySelector('input')!.click();
        materials.querySelector('button')!.click();
        await vi.waitFor(()=>expect(materials.querySelectorAll('input')).toHaveLength(2));
        materials.querySelectorAll('input')[1]!.click();
        expect(inspectSession).toHaveBeenCalledWith(expect.objectContaining({after:'r1',...source}));
        panel.querySelector<HTMLInputElement>('form input[required]')!.value='复核';
        for (const select of panel.querySelectorAll('fieldset select')) {
            (select as HTMLSelectElement).selectedIndex=1;select.dispatchEvent(new Event('change'));
        }
        expect(panel.querySelector('textarea')!.required).toBe(false);
        button('核对各阶段成员').click();
        await vi.waitFor(()=>expect(button('确认所有成员并开始')).toBeTruthy());
        expect(preview).toHaveBeenCalledWith(expect.objectContaining({sessionSource:{...source,keys:['msg','file']},initialInput:undefined}));
        expect(panel.textContent).toContain('附件 · 账簿.pdf');
        button('确认所有成员并开始').click();
        await vi.waitFor(()=>expect(change).toHaveBeenCalledWith(expect.objectContaining({kind:'start',confirmDigest:'checked',
            sessionSource:{...source,keys:['msg','file']}})));
        expect(dock.textContent).toContain('十二月已核验');
        dock.querySelector('button')!.click();expect(open).toHaveBeenCalledWith('run','main');
        cards.length=0;window.dispatchEvent(new Event('online'));
        await vi.waitFor(()=>expect(dock.querySelector('article')).toBeNull());
        dock.querySelector('summary')!.click();
        inspectSession.mockClear();
        window.dispatchEvent(new Event('online'));
        await Promise.resolve();
        expect(inspectSession).not.toHaveBeenCalled();
        dock.querySelector('summary')!.click();
        await vi.waitFor(()=>expect(inspectSession).toHaveBeenCalledOnce());
    } finally {close();await page.destroy();dock.remove();panel.remove();}
});

it('pauses and steers a running node, compares final boards, and opens the fork receipt',async()=>{
    setLocale('zh-CN');
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    type State=import('@nestos/app-contracts/services').NodeStatus;
    const scope={rootRunId:'run',runId:'run',branchId:'a'};
    const settings:RoomSettings={title:'核查',rules:'',tokenBudget:20000,maxTurns:2,members:[]};
    let status:State='running';
    const readBranch:Api['readBranch']=async req=>({branch:{...scope,branchId:req.branchId},branches:[scope,{...scope,branchId:'b'}],
        plan:{title:'复核',policy:{maxDepth:1,maxConcurrency:1,rootTokenBudget:20000,wallClockTimeoutMs:10000,approvalTimeoutMs:5000},
            nodes:[{nodeId:'stage',dependsOn:[],onSignal:[],executor:{nodeKind:'swarm_room',settings,fallbackModels:[]}}]},
        invocations:[{...scope,invocationId:'inv',nodeId:'stage',attemptSeq:1,pinnedSnapshotIds:[],pinnedEntryIds:[],publishedSnapshotId:'cut',status}],
        snapshots:[{snapshotId:'cut',parentSnapshotIds:[],entryIds:[],producer:{...scope,nodeId:'stage',invocationId:'inv',attemptSeq:1}}],
        confirmDigest:'confirmed',budget:{limit:20000,spent:1,reserved:0}});
    const readSnapshot:Api['readSnapshot']=async req=>({entries:[{entryId:'result',kind:'decision',status:'active',title:'结论'+req.branchId,
        body:'记录',citations:[],provenance:{...scope,nodeId:'stage',invocationId:'inv',attemptSeq:1,authorType:'agent',authorId:'qa',createdAt:''}}],
        citations:[],comparisonSnapshotIds:[],diff:{added:[],modified:[],removed:[],overturned:[],deadEnds:[]}});
    const change=vi.fn<Api['change']>(async req=>{
        if (req.kind==='pauseRunningNode') status='paused_human';
        if (req.kind==='injectHumanSteerAndResume') status='completed';
        return {...req,branchId:req.kind==='fork'?req.newBranchId:req.branchId};
    });
    const open=vi.fn(async()=>{}),api:Api={readBranch,readSnapshot,change,preview:vi.fn(),inspectSession:vi.fn(),listRuns:vi.fn(),
        readSource:vi.fn(),readEntries:async()=>[],fetchBlobLines:vi.fn(),listAudit:vi.fn(),readAudit:vi.fn(),previewRevision:vi.fn()};
    const page=new RoomChainPage({projectId:'root',chainId:'run',branchId:'a',open,title(){},backend:{roomWorkflows:api,
        roomChains:vi.fn(),changeRoomChain:vi.fn(),listRooms:vi.fn(),roomTargets:vi.fn(),readRoom:vi.fn()}});
    const panel=document.createElement('section');document.body.append(panel);
    const buttons=(title:string)=>[...panel.querySelectorAll('button')].filter(b=>b.textContent===title);
    try {
        await page.mount(panel);buttons('暂停并插话')[0]!.click();
        await vi.waitFor(()=>expect(buttons('提交指令并继续')).toHaveLength(1));
        buttons('提交指令并继续')[0]!.click();
        await vi.waitFor(()=>expect(panel.querySelector('textarea')).toBeTruthy());
        panel.querySelector('input')!.value='修正';panel.querySelector('textarea')!.value='核查日期';
        buttons('提交指令并继续').at(-1)!.click();
        await vi.waitFor(()=>expect(panel.textContent).toContain('已完成'));
        expect(change).toHaveBeenCalledWith(expect.objectContaining({kind:'injectHumanSteerAndResume',invocationId:'inv',
            edits:[{title:'修正',body:'核查日期',citations:[],supersedes:[]}]}));
        buttons('对比最终黑板')[0]!.click();
        await vi.waitFor(()=>expect([...panel.querySelectorAll('.room-workflow-comparison h5')].map(el=>el.textContent)).toEqual(['结论a','结论b']));
        const select=panel.querySelector('select')!;select.value='b';select.dispatchEvent(new Event('change'));
        await vi.waitFor(()=>expect(open).toHaveBeenCalledWith('run','b'));
        buttons('黑板')[0]!.click();
        await vi.waitFor(()=>expect(buttons('从此快照创建分支')).toHaveLength(1));
        buttons('从此快照创建分支')[0]!.click();
        await vi.waitFor(()=>expect(change).toHaveBeenCalledWith(expect.objectContaining({kind:'fork',branchId:'a',snapshotId:'cut'})));
        const req=change.mock.calls.at(-1)![0];
        expect(req.kind==='fork' && open.mock.calls).toContainEqual(['run',req.kind==='fork' && req.newBranchId]);
    } finally {await page.destroy();panel.remove();}
});

it('offers a retry only on the latest blocked attempt while keeping the earlier failure visible',async()=>{
    setLocale('zh-CN');
    const {WorkflowRunPage}=await import('../src/rooms/workflow-page');
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    type Row=import('@nestos/app-contracts/services').NodeInvocation;
    const blocked:Row={runId:'r',rootRunId:'r',branchId:'b',nodeId:'gate',invocationId:'one',attemptSeq:1,status:'blocked',
        errorCode:'MISSING_HANDOFF',pinnedSnapshotIds:[],pinnedEntryIds:[]};
    const rows=[blocked];
    const readBranch:Api['readBranch']=async()=>({branch:{runId:'r',rootRunId:'r',branchId:'b'},confirmDigest:'v1',snapshots:[],
        plan:{title:'Review',policy:{rootTokenBudget:10000,maxConcurrency:1,maxDepth:0,wallClockTimeoutMs:20000,approvalTimeoutMs:10000},
            nodes:[{nodeId:'gate',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate',registeredGateId:'no-disputes'}}]},
        budget:{limit:10000,spent:0,reserved:0},invocations:rows});
    const page=new WorkflowRunPage({readBranch} as Api,'root','r','b',async()=>[],()=>{},async work=>{await work();},()=>{},async()=>{});
    await page.refresh();
    const retryButtons=()=>[...page.element.querySelectorAll('button')].filter(b=>b.textContent==='重试阶段');
    expect(retryButtons()).toHaveLength(1);
    rows.push({...blocked,invocationId:'two',attemptSeq:2,status:'completed',errorCode:undefined});
    await page.refresh();
    expect(retryButtons()).toHaveLength(0);
    const history=page.element.querySelector<HTMLDetailsElement>('.swarm-attempt-history')!;
    expect(history.querySelector('li')).toBeNull();
    history.open=true;
    await vi.waitFor(()=>expect(page.element.textContent).toContain('历史记录（第 1 次）'));
    expect(page.element.textContent).toContain('MISSING_HANDOFF');
});

it('explains a rejected evidence gate and opens only its pinned original input on demand',async()=>{
    setLocale('zh-CN');
    const {WorkflowRunPage}=await import('../src/rooms/workflow-page');
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    const branch={runId:'run',branchId:'practice',rootRunId:'run'};
    const gate={...branch,nodeId:'verify',invocationId:'gate',attemptSeq:1,status:'blocked' as const,errorCode:'GATE_REJECTED',
        statusSince:Date.parse('2026-12-07T14:28:07.303Z'),publishedSnapshotId:'result',pinnedEntryIds:['original'],pinnedSnapshotIds:['seed']};
    const source={...gate,nodeId:'$input',invocationId:'input'};
    const readBranch:Api['readBranch']=async()=>({branch,confirmDigest:'digest',budget:{limit:100,spent:0,reserved:0},
        plan:{title:'Practice',policy:{rootTokenBudget:100,maxDepth:0,maxConcurrency:1,wallClockTimeoutMs:10000,approvalTimeoutMs:10000},
            nodes:[{nodeId:'verify',dependsOn:[],onSignal:[],executor:{nodeKind:'deterministic_gate',registeredGateId:'evidence-present'}}]},
        invocations:[gate],snapshots:['other','seed'].map(snapshotId=>({snapshotId,producer:source,entryIds:['original'],parentSnapshotIds:[]}))});
    const readSnapshot=vi.fn<Api['readSnapshot']>(async()=>({comparisonSnapshotIds:[],citations:[],diff:{added:[],modified:[],removed:[],overturned:[],deadEnds:[]},
        entries:[{entryId:'original',kind:'evidence',status:'invalidated',title:'盘点原始材料',body:'',citations:[],
            provenance:{...source,createdAt:'2026-12-07',authorId:'reviewer',authorType:'human'}}]}));
    const change=vi.fn();
    const page=new WorkflowRunPage({readBranch,readSnapshot,change} as unknown as Api,'root','run','practice',async()=>[],()=>{},async work=>{await work();},()=>{},async()=>{});
    await page.refresh();
    expect(page.element.textContent).toContain('校验时为 0 条（GATE_REJECTED）');
    expect(page.element.querySelector('time')?.dateTime).toBe('2026-12-07T14:28:07.303Z');
    expect(readSnapshot).not.toHaveBeenCalled();
    const button=[...page.element.querySelectorAll('button')].find(b=>b.textContent==='查看原始输入');
    expect(button).toBeDefined();
    button!.click();
    await vi.waitFor(()=>expect(page.element.textContent).toContain('已失效'));
    expect(readSnapshot).toHaveBeenCalledWith(expect.objectContaining({snapshotId:'seed',branchId:'practice'}));
    expect(change).not.toHaveBeenCalled();
});

it('renders connected stage pipeline, budget meter, and status badges via workbench-ui primitives', async () => {
    setLocale('zh-CN');
    const {WorkflowRunPage} = await import('../src/rooms/workflow-page');
    type Api = import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    const settingsA: RoomSettings = {title: '调研组', rules: '', maxTurns: 2, tokenBudget: 10000, members: []};
    const settingsB: RoomSettings = {title: '评审组', rules: '', maxTurns: 2, tokenBudget: 10000, members: []};
    const scope = {rootRunId: 'r1', runId: 'r1', branchId: 'b1'};
    const readBranch: Api['readBranch'] = async () => ({
        branch: scope,
        confirmDigest: 'd1',
        budget: {limit: 10000, spent: 8000, reserved: 0},
        plan: {
            title: '双阶段编排',
            policy: {rootTokenBudget: 10000, maxConcurrency: 1, maxDepth: 1, wallClockTimeoutMs: 60000, approvalTimeoutMs: 60000},
            nodes: [
                {nodeId: 'n1', dependsOn: [], onSignal: [], executor: {nodeKind: 'swarm_room', settings: settingsA, fallbackModels: []}},
                {nodeId: 'n2', dependsOn: ['n1'], onSignal: [], checkpointBeforeStart: true, executor: {nodeKind: 'swarm_room', settings: settingsB, fallbackModels: []}},
            ],
        },
        invocations: [
            {...scope, invocationId: 'i1', nodeId: 'n1', attemptSeq: 1, status: 'completed', pinnedEntryIds: [], pinnedSnapshotIds: [], publishedSnapshotId: 's1'},
            {...scope, invocationId: 'i2', nodeId: 'n2', attemptSeq: 1, status: 'waiting_approval', pinnedEntryIds: [], pinnedSnapshotIds: ['s1'], reviewSnapshotId: 's1'},
        ],
        snapshots: [{snapshotId: 's1', parentSnapshotIds: [], entryIds: [], producer: {...scope, nodeId: 'n1', invocationId: 'i1', attemptSeq: 1}}],
    });
    const page = new WorkflowRunPage({readBranch} as Api, 'root', 'r1', 'b1', async () => [], () => {}, async work => {await work();}, () => {}, async () => {});
    await page.refresh();
    expect(page.element.querySelector('.workbench-swarm-budget')?.getAttribute('data-tone')).toBe('warning');
    expect(page.element.querySelector('.workbench-swarm-budget__percent')?.textContent).toBe('80%');
    const steps = page.element.querySelectorAll('.workbench-swarm-pipeline__step');
    expect(steps).toHaveLength(2);
    expect(steps[0]?.getAttribute('data-tone')).toBe('success');
    expect(steps[1]?.getAttribute('data-tone')).toBe('warning');
    expect(page.element.querySelector('.workbench-swarm-pipeline__connector')?.getAttribute('data-checkpoint')).toBe('true');
    expect(page.element.querySelectorAll('.workbench-swarm-badge').length).toBeGreaterThanOrEqual(2);
});

it('groups parallel DAG layers, collapses retried attempts in-place, mutes downstream blocked/stale stages, and supports raising budget on retry', async () => {
    setLocale('zh-CN');
    const {WorkflowRunPage} = await import('../src/rooms/workflow-page');
    type Api = import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    type Row = import('@nestos/app-contracts/services').NodeInvocation;
    const mkRoom = (title: string): RoomSettings => ({title, rules: '', maxTurns: 2, tokenBudget: 10000, members: []});
    const scope = {rootRunId: 'r2', runId: 'r2', branchId: 'b2'};
    const invocations: Row[] = [
        {...scope, invocationId: 'a1', nodeId: 'fin', attemptSeq: 1, status: 'completed', pinnedEntryIds: [], pinnedSnapshotIds: [], publishedSnapshotId: 's-fin'},
        {...scope, invocationId: 'b1', nodeId: 'legal', attemptSeq: 1, status: 'blocked', errorCode: 'BUDGET_EXCEEDED', pinnedEntryIds: [], pinnedSnapshotIds: []},
        {...scope, invocationId: 'b2', nodeId: 'legal', attemptSeq: 2, status: 'completed', pinnedEntryIds: [], pinnedSnapshotIds: [], publishedSnapshotId: 's-legal'},
        {...scope, invocationId: 'c1', nodeId: 'red', attemptSeq: 1, status: 'blocked', errorCode: 'BUDGET_EXCEEDED', pinnedEntryIds: [], pinnedSnapshotIds: ['s-fin', 's-legal']},
        {...scope, invocationId: 'c2', nodeId: 'red', attemptSeq: 2, status: 'blocked', errorCode: 'BUDGET_EXCEEDED', pinnedEntryIds: [], pinnedSnapshotIds: ['s-fin', 's-legal']},
        // Old stale downstream failure from an earlier cut should be hidden when upstream is blocked
        {...scope, invocationId: 'd1', nodeId: 'memo', attemptSeq: 1, status: 'blocked', errorCode: 'OLD_ERROR', pinnedEntryIds: [], pinnedSnapshotIds: ['s-old']},
    ];
    const readBranch: Api['readBranch'] = async () => ({
        branch: scope,
        confirmDigest: 'd2',
        budget: {limit: 450000, spent: 441936, reserved: 0},
        plan: {
            title: '尽调战情室',
            policy: {rootTokenBudget: 450000, maxConcurrency: 3, maxDepth: 1, wallClockTimeoutMs: 60000, approvalTimeoutMs: 60000},
            nodes: [
                {nodeId: 'fin', dependsOn: [], onSignal: [], executor: {nodeKind: 'swarm_room', settings: mkRoom('财务法证'), fallbackModels: []}},
                {nodeId: 'legal', dependsOn: [], onSignal: [], executor: {nodeKind: 'swarm_room', settings: mkRoom('法务合同'), fallbackModels: []}},
                {nodeId: 'red', dependsOn: ['fin', 'legal'], onSignal: [], executor: {nodeKind: 'swarm_room', settings: mkRoom('投委会红队'), fallbackModels: []}},
                {nodeId: 'memo', dependsOn: ['red'], onSignal: [], executor: {nodeKind: 'swarm_room', settings: mkRoom('投委会备忘录'), fallbackModels: []}},
            ],
        },
        invocations,
        snapshots: [],
    });
    const change = vi.fn<Api['change']>(async req => ({operationId: req.operationId, runId: req.runId, branchId: req.branchId}));
    const page = new WorkflowRunPage({readBranch, change} as unknown as Api, 'root', 'r2', 'b2', async () => [], () => {}, async work => {await work();}, () => {}, async () => {});
    await page.refresh();

    // Parallel layer groups fin & legal into one column
    const parallelLayers = page.element.querySelectorAll('.workbench-swarm-pipeline__layer[data-parallel="true"]');
    expect(parallelLayers).toHaveLength(1);
    expect(parallelLayers[0]!.querySelectorAll('.workbench-swarm-pipeline__step')).toHaveLength(2);

    // Exactly 4 top-level stage cards (not 6 raw invocation cards)
    const topCards = page.element.querySelectorAll('.swarm-node-list > .swarm-node-card');
    expect(topCards).toHaveLength(4);

    // Downstream memo card is muted/upstream_blocked and does NOT render its old error callout directly
    const memoCard = topCards[3]!;
    expect(memoCard.getAttribute('data-muted')).toBe('true');
    expect(memoCard.textContent).toContain('上游受阻 · 未执行');
    expect(memoCard.querySelector(':scope > .swarm-callout--danger')).toBeNull();

    // Budget-exceeded stage offers adding extra budget (+ tokens) and continuing
    const budgetInput = page.element.querySelector<HTMLInputElement>('.swarm-budget-retry input[type="number"]')!;
    expect(Number(budgetInput.value)).toBeGreaterThanOrEqual(50000);
    budgetInput.value = '150000';
    budgetInput.dispatchEvent(new Event('input'));
    expect(page.element.textContent).toContain('追加后总预算 600000 tokens');
    const raiseBtn = [...page.element.querySelectorAll('button')].find(b => b.textContent === '追加预算并继续')!;
    raiseBtn.click();
    await vi.waitFor(() => expect(change).toHaveBeenCalledTimes(1));
    expect(change.mock.calls[0]![0]).toMatchObject({kind: 'retry', invocationId: 'c2', tokenBudgetLimit: 600000});
});

it('limits rendered choices while searching all 10,000 rooms and retaining the selected identity', async () => {
    const {RoomChainPlanForm}=await import('../src/rooms/chain-plan');
    const rooms=Array.from({length:10_000},(_,i)=>({id:String(i),title:`Review ${i}`}));
    rooms[0]!.title=rooms[1]!.title='Duplicate';
    const listRooms=vi.fn(async()=>rooms),preview=vi.fn();
    const form=await RoomChainPlanForm.open({listRooms,roomTargets:async()=>[]},'root',preview);
    const field=form.element.querySelector('fieldset')!;
    const select=field.querySelector('select')!,search=field.querySelector<HTMLInputElement>('[type=search]')!;
    expect(select.options).toHaveLength(51);
    expect(select.options[1]?.label).toBe('Duplicate · 0');
    field.querySelector<HTMLButtonElement>('.swarm-stage-card__picker button')!.click();
    expect(select.options).toHaveLength(101);
    search.value='REVIEW 9999';search.dispatchEvent(new Event('input'));
    expect(select.options).toHaveLength(2);
    select.value='9999';select.dispatchEvent(new Event('change'));
    search.value='';search.dispatchEvent(new Event('input'));
    expect(select.value).toBe('9999');
    expect(listRooms).toHaveBeenCalledOnce();
});

it('refreshes the run index once after an archive receipt and coalesces changes while writing',async()=>{
    const run={runId:'run',branchId:'branch',title:'Review',createdAt:1};
    const listRuns=vi.fn().mockResolvedValueOnce({runs:[run],legacyRuns:[]}).mockResolvedValue({runs:[],legacyRuns:[]});
    const change=vi.fn(async()=>({operationId:'op',...run}));
    const page=new RoomChainPage({projectId:'root',title(){},open:vi.fn(),backend:{
        roomWorkflows:{listRuns,change} as unknown as import('@nestos/app-contracts/services').RoomWorkflowOperatorPort,
        roomChains:vi.fn(),changeRoomChain:vi.fn(),listRooms:vi.fn(),readRoom:vi.fn(),roomTargets:vi.fn(),
    }});
    const panel=document.createElement('div');
    try {
        await page.mount(panel);
        panel.querySelector<HTMLButtonElement>('[data-action=archive]')!.click();
        for (let i=0;i<1000;i++) page.invalidate();
        await vi.waitFor(()=>expect(listRuns).toHaveBeenCalledTimes(2));
        expect(panel.textContent).not.toContain(run.title);
        expect(change).toHaveBeenCalledOnce();
    } finally {await page.destroy();}
});

it('coalesces a burst of workflow invalidations, respects the latest filter and stops when hidden', async()=>{
    const {WorkflowFamilyList}=await import('../src/rooms/workflow-family');
    type Api=import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    let release!:(value:{runs:[]})=>void;
    const listRuns=vi.fn<Api['listRuns']>().mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}))
        .mockResolvedValue({runs:[]});
    const list=new WorkflowFamilyList({listRuns} as unknown as Api,vi.fn(),vi.fn());
    list.show('root');
    for (let i=0;i<10000;i++) list.invalidate('root');
    const select=list.element.querySelector('select')!;
    select.value='running';select.dispatchEvent(new Event('change'));
    expect(listRuns).toHaveBeenCalledOnce();
    release({runs:[]});
    await vi.waitFor(()=>expect(listRuns).toHaveBeenCalledTimes(2));
    expect(listRuns.mock.calls[1]![0]).toMatchObject({status:'running',projectId:'root'});
    list.show();
    list.invalidate('root');
    expect(listRuns).toHaveBeenCalledTimes(2);
});

it('reuses a pending archive operation across refresh and releases it after the actual receipt',async()=>{
    const run={runId:'run',branchId:'branch',title:'Review',createdAt:1};
    const listRuns=vi.fn().mockResolvedValue({runs:[run],legacyRuns:[]});
    const change=vi.fn().mockRejectedValueOnce({code:'ETIMEOUT',outcome:'unknown'}).mockImplementation(async request=>request);
    const page=new RoomChainPage({projectId:'root',title(){},open:vi.fn(),backend:{
        roomWorkflows:{listRuns,change} as unknown as import('@nestos/app-contracts/services').RoomWorkflowOperatorPort,
        roomChains:vi.fn(),changeRoomChain:vi.fn(),listRooms:vi.fn(),readRoom:vi.fn(),roomTargets:vi.fn(),
    }});
    const panel=document.createElement('div');
    const archive=()=>panel.querySelector<HTMLButtonElement>('[data-action=archive]')!.click();
    try {
        await page.mount(panel);
        archive();
        await vi.waitFor(()=>expect(panel.textContent).toContain('ETIMEOUT'));
        expect(page.canAutoClose()).toBe(false);
        await page.activate();
        expect(change).toHaveBeenCalledOnce();
        archive();
        await vi.waitFor(()=>expect(page.canAutoClose()).toBe(true));
        expect(change).toHaveBeenCalledTimes(2);
        expect(change.mock.calls[1]![0]).toEqual(change.mock.calls[0]![0]);
    } finally {await page.destroy();}
});

it('releases the legacy continue operation only after a successful receipt',async()=>{
    const run={id:'run',title:'Review',updatedAt:1,admitted:false,stages:[]};
    const changeRoomChain=vi.fn().mockRejectedValueOnce({code:'ETIMEOUT',outcome:'unknown'}).mockResolvedValue({...run,admitted:true});
    const page=new RoomChainPage({projectId:'root',chainId:'run',title(){},open:vi.fn(),backend:{
        roomChains:async()=>({kind:'read',run}),changeRoomChain,listRooms:vi.fn(),readRoom:vi.fn(),roomTargets:vi.fn(),
    }});
    const panel=document.createElement('div');
    const resume=()=>[...panel.querySelectorAll('button')].find(button=>button.textContent==='继续此阶段')!.click();
    try {
        await page.mount(panel);
        resume();
        await vi.waitFor(()=>expect(panel.textContent).toContain('ETIMEOUT'));
        expect(page.canAutoClose()).toBe(false);
        resume();
        await vi.waitFor(()=>expect(page.canAutoClose()).toBe(true));
        expect(changeRoomChain).toHaveBeenCalledTimes(2);
        expect(changeRoomChain.mock.calls[1]![0]).toEqual(changeRoomChain.mock.calls[0]![0]);
    } finally {await page.destroy();}
});
