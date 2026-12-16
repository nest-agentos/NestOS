// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {createSettingsFactory} from '@nestos/app-settings';
import {CostEditor} from '@nestos/llm-ui-adapter/settings';

const row = {sessionId:'external',hour:0,modelId:'<img>',providerId:'p',costUsd:null,
    tokens:{inputTokens:10,outputTokens:5,cacheReadTokens:3,cacheWriteTokens:2,reasoningTokens:2}};
it('renders external hours without adding reasoning twice and discards stale results', async () => {
    const root=document.createElement('div');
    let resolve!:(v:unknown)=>void;
    const projectHourlyUsage=vi.fn().mockImplementationOnce(()=>new Promise(r=>resolve=r))
        .mockResolvedValue([{profileId:'codex',rows:[row]},{profileId:'agy',quotaOnly:true,quotaSample:{observedAt:10,quota:{windows:[{id:'primary',usedPercent:35}]}},rows:[]}]);
    const cells={hourlyProjects:async()=>[{id:'x',name:'r1:x1'}],projectHourlyUsage};
    const factory=createSettingsFactory({cells,llmUiEditors:{CostEditor},agentService:{queryCosts:async()=>[]}} as never);
    document.body.append(root);
    const view=await factory(root,{target:{kind:'configuration',id:'cost'}} as never);
    expect(projectHourlyUsage).not.toHaveBeenCalled();
    const fold=root.querySelector<HTMLDetailsElement>('.cost-fold')!;
    fold.open=true;
    await vi.waitFor(()=>expect(projectHourlyUsage).toHaveBeenCalledWith('x',expect.any(Number),expect.any(Number)));
    root.querySelector<HTMLButtonElement>('[data-period=today]')!.click();
    await vi.waitFor(()=>expect(root.textContent).toContain('20 tokens'));
    resolve([{profileId:'late',rows:[]}]);
    await Promise.resolve();
    expect(root.textContent).not.toContain('late');
    expect(root.textContent).toContain('agy');
    expect(root.textContent).toContain('65%');
    for(const details of root.querySelectorAll('.cost-harness-list details')){details.open=true;details.dispatchEvent(new Event('toggle'));}
    expect(root.textContent).toContain('external');
    expect(root.querySelector('.cost-harness-list img')).toBeNull();
    await view!.destroy();
    expect(root.textContent).toBe('');
});

it('isolates identical sessions and quota windows across Cells and labels missing quota', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const cells = {hourlyProjects:async () => [{id:'a',name:'A:repo'},{id:'b',name:'B:repo'}],
        projectHourlyUsage:async (id:string) => [{profileId:'codex',rows:[row], quotaSample:id === 'b' ? undefined :
            {observedAt:10,quota:{windows:[{id:'primary',usedPercent:35}]}}}]};
    const factory = createSettingsFactory({cells,llmUiEditors:{CostEditor},agentService:{queryCosts:async()=>[]}} as never);
    const view = await factory(root,{target:{kind:'configuration',id:'cost'}} as never);
    root.querySelector<HTMLDetailsElement>('.cost-fold')!.open = true;
    await vi.waitFor(()=>expect(root.textContent).toContain('A:repo · codex · 20 tokens'));
    expect(root.textContent).toContain('65%');
    const select = root.querySelector<HTMLSelectElement>('.cost-fold select')!;
    select.value = 'b'; select.dispatchEvent(new Event('change'));
    await vi.waitFor(()=>expect(root.textContent).toContain('B:repo · codex · 20 tokens'));
    expect(root.textContent).not.toContain('65%');
    expect(root.textContent).toContain('未收到供应商额度');
    await view!.destroy();
});

it('reads the monthly summary once and loads only the requested user detail, dropping stale responses', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const policy = {userId:'admin', period:'2026-01', remaining:50,monthlyTokens:100};
    const summary = vi.fn(async () => ({policy, users:['admin','alice'], summaries:[policy,{...policy,userId:'alice',remainingUsdMicros:null}]}));
    let finish!:(page:unknown)=>void;
    const usagePage = vi.fn().mockImplementationOnce(()=>new Promise(r=>finish=r)).mockResolvedValue({
        userId:'alice',more:false,rows:[{day:'2026-01-01',sessionId:'<img>',providerId:'p', modelId:'m',tokens:30,requests:1,unpriced:1,usdMicros:0}]});
    const factory = createSettingsFactory({userPermissions:{modelBudgets:{summary,usagePage}},llmUiEditors:{CostEditor},
        agentService:{queryCosts:async()=>[]}} as never);
    const view = await factory(root,{target:{kind:'configuration',id:'cost'}} as never);
    expect(root.querySelector('.um-usage')!.textContent).toContain('50%');
    expect(usagePage).not.toHaveBeenCalled();
    root.querySelector<HTMLDetailsElement>('.cost-platform')!.open = true;
    await vi.waitFor(()=>expect(usagePage).toHaveBeenCalledOnce());
    const select = root.querySelector<HTMLSelectElement>('.cost-platform select')!;
    select.value = 'alice'; select.dispatchEvent(new Event('change'));
    await vi.waitFor(()=>expect(root.textContent).toContain('<img>'));
    finish({userId:'admin',rows:[]}); await Promise.resolve();
    expect(usagePage.mock.calls[0][4].aborted).toBe(true);
    expect(root.querySelector('.cost-platform img')).toBeNull();
    expect(root.textContent).toContain('<img>');
    expect(summary).toHaveBeenCalledOnce();
    await view!.destroy();
});

it('opens the account and local summaries with two reads and bounded tables for large histories', async () => {
    const policy = {userId:'admin',period:'2026-01',remaining:50,monthlyTokens:100};
    const summary = vi.fn(async()=>({policy})), usagePage = vi.fn(), projectHourlyUsage = vi.fn();
    const records = Array.from({length:5000}, (_,i) => ({date:'2026-01-01',sessionId:String(i),providerId:'p',
        modelId:'m'+i%20,inputTokens:30,outputTokens:10,cost:0.01,requests:1}));
    const queryCosts = vi.fn(async()=>records);
    const factory = createSettingsFactory({userPermissions:{modelBudgets:{summary,usagePage}},llmUiEditors:{CostEditor},
        cells:{hourlyProjects:vi.fn(),projectHourlyUsage},agentService:{queryCosts}} as never);
    for (const state of ['cold','warm']) {
        const root = document.createElement('div');
        document.body.append(root);
        const start = performance.now();
        const view = await factory(root,{target:{kind:'configuration',id:'cost'}} as never);
        const durationMs = performance.now() - start;
        expect(root.querySelectorAll('#cost-details tbody tr')).toHaveLength(70);
        expect(root.querySelector('.um-usage')).not.toBeNull();
        expect(durationMs).toBeLessThan(5000);
        console.info('cost.render.test', {state, durationMs, records:records.length});
        await view!.destroy();
        root.remove();
    }
    expect(summary).toHaveBeenCalledTimes(2);
    expect(queryCosts).toHaveBeenCalledTimes(2);
    expect(usagePage).not.toHaveBeenCalled();
    expect(projectHourlyUsage).not.toHaveBeenCalled();
});
