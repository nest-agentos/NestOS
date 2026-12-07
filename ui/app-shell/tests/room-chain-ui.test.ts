// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {setLocale} from '@nestos/common';
import {RoomChainPage} from '../src/rooms/chain-page';
import type {RoomChainRead, RoomChainReadResult, RoomSettings} from '@nestos/app-contracts/services';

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
            group: {name: '核查讨论组', roles: [], settings}}]}),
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
        (fields[1]!.querySelector('input[type=checkbox]') as HTMLInputElement).click();
        button('核对各阶段成员').click();
        await vi.waitFor(() => expect(panel.textContent).toContain('核对成员 · 主持人 · 模型连接 · 模型 A'));
        expect(change).not.toHaveBeenCalled();
        expect(read.mock.calls.at(-1)?.[0]).toMatchObject({plan: {stages: [
            {source: {kind: 'room', id: 'room'}}, {source: {kind: 'group', id: 'group', revision: 3}, checkpoint: true},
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
    const readSource=vi.fn<Api['readSource']>(async()=>({startLine:1,totalLines:2,lines:['原始记录','核查指标']}));
    const provenance={...row,authorId:'qa',authorType:'agent' as const,createdAt:'2026-12-07T00:00:00Z'};
    const claim={entryId:'claim',kind:'claim' as const,status:'disputed' as const,title:'金额分歧',body:'待复核',citations:['ev'],provenance};
    const evidence={entryId:'ev',kind:'evidence' as const,status:'active' as const,title:'账簿',body:'证据摘要',citations:[],
        provenance:{...provenance,sourceBlobShas:['blob']}};
    const readSnapshot=vi.fn<Api['readSnapshot']>(async request=>({entries:request.snapshotId==='snapshot'?[claim]:[evidence],
        comparisonSnapshotIds:[],diff:{added:['claim'],modified:[],removed:[],overturned:[],deadEnds:[]},
        citations:[{entryId:'ev',snapshotId:'origin',title:'账簿'}]}));
    const change=vi.fn<Api['change']>(async request=>({...request}));
    const page=new RoomChainPage({projectId:'root',chainId:'run',branchId:'branch',title(){},async open(){},backend:{
        roomChains:vi.fn(),changeRoomChain:vi.fn(),listRooms:vi.fn(),readRoom:vi.fn(),
        roomTargets:async()=>[{kind:'connection',id:'test',name:'测试模型',defaultModelId:'model-a',models:[{id:'model-a',label:'A',reasoningEfforts:[]}]}],
        roomWorkflows:{readBranch,previewRevision,change,preview:vi.fn(),readSnapshot,listRuns:vi.fn(),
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
        expect(readSource).toHaveBeenCalledWith(expect.objectContaining({blobSha:'blob',snapshotId:'origin',startLine:1,endLine:40}));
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
        roomWorkflows:{listRuns,previewRevision:vi.fn(),preview:vi.fn(),readSnapshot:vi.fn(),readBranch:vi.fn(),change:vi.fn(),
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
