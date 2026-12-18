// @vitest-environment jsdom
import {expect,it} from 'vitest';
import {contextUsagePart,contextUsageRenderer} from './context-usage';

it('updates the folded summary and disposes its DOM without exposing other request fields', () => {
    const root = document.createElement('div');
    const part = {kind:'extension' as const,id:'usage',type:contextUsagePart,
        data:{total:2048,toolDefinitions:1024,remainingTokens:0,private:'secret'}};
    const mounted = contextUsageRenderer(root,part,{} as never);
    expect(root.querySelector('details')?.open).toBe(false);
    expect(root.querySelector('summary')?.textContent).toContain('2.0 KiB');
    expect(root.querySelectorAll('tr')).toHaveLength(2);
    expect(root.textContent).not.toContain('secret');
    mounted.update?.({...part,data:{total:74,skills:21}},{} as never);
    expect(root.querySelectorAll('tr')).toHaveLength(1);
    expect(root.textContent).toContain('21 B');
    mounted.destroy();
    expect(root.childNodes).toHaveLength(0);
});
