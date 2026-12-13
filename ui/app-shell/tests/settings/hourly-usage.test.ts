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
