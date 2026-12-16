// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { CostRecord } from '@nestos/kernel-adapters/contracts';
import { CostEditor } from '@nestos/llm-ui-adapter/settings';
import { costTrendBuckets, costTrendRange, renderCostTrend } from '@nestos/llm-ui-adapter/settings';

const editors: CostEditor[] = [];
afterEach(async () => {
    await Promise.all(editors.splice(0).map(editor => editor.destroy()));
    vi.useRealTimers(); document.body.innerHTML = '';
});
function record(date: string, cost = 1): CostRecord {
    return { date, cost, requests: 1, sessionId: 's', providerId: 'p', connectionId: 'c', modelId: 'm', inputTokens: 10, outputTokens: 5 };
}
async function mount(queryCosts = vi.fn().mockResolvedValue([record('2026-01-01')])) {
    const container = document.createElement('div'); document.body.append(container);
    const editor = new CostEditor(container, { queryCosts } as never, {}); editors.push(editor);
    await editor.init(container); return { container, queryCosts };
}
function openTrend(container: HTMLElement): void {
    const details = container.querySelector<HTMLDetailsElement>('#cost-trend-details')!;
    details.open = true; details.dispatchEvent(new Event('toggle'));
}

it('uses UTC boundaries and twelve calendar months across a year transition', () => {
    const now = new Date('2026-01-01T00:30:00+08:00');
    expect(costTrendRange('day', now)).toEqual({ dateFrom: '2025-12-01', dateTo: '2025-12-31' });
    const range = costTrendRange('month', now);
    expect(range).toEqual({ dateFrom: '2025-01-01', dateTo: '2025-12-31' });
    expect(costTrendBuckets([], 'month', range)).toHaveLength(12);
});

it('aggregates providers without including records beyond the selected period', () => {
    const records = [record('2026-01-01', 2), record('2026-01-01', 3), record('2025-12-31', 100), record('2026-01-04', 100)];
    const range = { dateFrom: '2026-01-01', dateTo: '2026-01-03' };
    expect(costTrendBuckets(records, 'day', range)).toEqual([
        { date: '2026-01-01', cost: 5, tokens: 30, requests: 2 },
        { date: '2026-01-02', cost: 0, tokens: 0, requests: 0 },
        { date: '2026-01-03', cost: 0, tokens: 0, requests: 0 },
    ]);
    expect(costTrendBuckets(records, 'month', range)[0]).toMatchObject({ cost: 5, tokens: 30, requests: 2 });
    const html = renderCostTrend(records, 'day', range);
    expect(html).toContain('2026-01-01: $5.0000');
    expect(html).not.toContain('NaN');
    expect(renderCostTrend([record('2026-01-01', 0)], 'day', range)).toContain('2026-01-01: $0.0000');
});

it('starts with a monthly summary and lazy, collapsed trends and pricing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-15T00:00:00Z'));
    const { container, queryCosts } = await mount();
    expect(queryCosts).toHaveBeenCalledTimes(1);
    expect(queryCosts).toHaveBeenCalledWith({ dateFrom: '2026-01-01', dateTo: '2026-01-15' });
    expect(container.querySelector<HTMLDetailsElement>('#cost-trend-details')!.open).toBe(false);
    expect(container.querySelector<HTMLDetailsElement>('#cost-panel-pricing')!.open).toBe(false);
    expect(container.querySelector('.settings-page__description')!.textContent).toContain('harness session');
    openTrend(container); await vi.advanceTimersByTimeAsync(0);
    expect(container.querySelectorAll('.cost-trend')).toHaveLength(2);
    container.querySelector<HTMLButtonElement>('[data-trend="month"]')!.click(); await vi.advanceTimersByTimeAsync(0);
    expect(queryCosts).toHaveBeenLastCalledWith({ dateFrom: '2025-02-01', dateTo: '2026-01-15' });
    expect(container.querySelectorAll('.cost-trend__column')).toHaveLength(24);
});

it('shows loading errors instead of a zero-cost summary', async () => {
    const { container } = await mount(vi.fn().mockRejectedValue(new Error('unavailable')));
    expect(container.querySelector('#cost-summary-grid')!.textContent).not.toContain('$0.00');
    expect(container.querySelector('#cost-summary-grid')!.textContent).not.toContain('加载中');
});

it('does not replace a newer trend with a slow older response', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-15T00:00:00Z'));
    let resolveOld!: (records: CostRecord[]) => void;
    const query = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise<CostRecord[]>(resolve => { resolveOld = resolve; }))
        .mockResolvedValue([record('2025-02-01', 9)]);
    const { container } = await mount(query);
    openTrend(container);
    container.querySelector<HTMLButtonElement>('[data-trend="month"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    resolveOld([record('2026-01-01', 100)]); await vi.advanceTimersByTimeAsync(0);
    expect(container.querySelector('#cost-trend-chart')!.innerHTML).toContain('2025-02-01');
    expect(container.querySelector('#cost-trend-chart')!.innerHTML).not.toContain('$100.0000');
});

it('distinguishes missing rates from zero cost and preserves microdollars', async () => {
    const missing = {...record('2026-01-01', 0), unpricedRequests: 1};
    const first = await mount(vi.fn().mockResolvedValue([missing]));
    expect(first.container.querySelector('#cost-summary-grid')?.textContent).toContain('未计价');
    expect(first.container.querySelector('#cost-summary-grid')?.textContent).not.toContain('$0.00');
});

it('preserves microdollars in the summary', async () => {
    const priced = await mount(vi.fn().mockResolvedValue([record('2026-01-01', 0.000124)]));
    expect(priced.container.querySelector('#cost-summary-grid')?.textContent).toContain('$0.000124');
});

it('keeps all sessions and model switches, counts cache once and filters locally', async () => {
    const rows = Array.from({length:52}, (_,i) => ({...record('2026-01-01'), sessionId:'session-' + i}));
    const query = vi.fn().mockResolvedValue([...rows, {...record('2026-01-01',0), sessionId:'session-1',
        modelId:'<img>', unpricedRequests:1, cacheReadTokens:3, cacheWriteTokens:2}]);
    const {container} = await mount(query);
    const root = container.querySelector('#cost-details')!;
    expect(root.querySelectorAll('section:first-of-type tbody tr')).toHaveLength(50);
    root.querySelectorAll<HTMLButtonElement>('button')[1].click();
    expect(root.querySelectorAll('section:first-of-type tbody tr')).toHaveLength(3);
    const select = root.querySelector('select')!;
    select.value = '<img>';
    select.dispatchEvent(new Event('change'));
    expect(root.querySelector('img')).toBeNull();
    const cells = Array.from(root.querySelectorAll('section:first-of-type tbody td'), td => td.textContent);
    expect(cells.slice(4)).toEqual(['20','10','5','5','1']);
    const session = root.querySelector('input')!;
    session.value = 'missing';
    session.dispatchEvent(new Event('input'));
    expect(root.querySelector('tbody tr')).toBeNull();
    expect(query).toHaveBeenCalledOnce();
});

it('applies an inclusive UTC date range and rejects ranges outside the Cells limit', async () => {
    const {container, queryCosts} = await mount();
    const apply = container.querySelector<HTMLButtonElement>('[data-apply]')!;
    container.querySelector<HTMLInputElement>('[data-start]')!.value = '2026-01-01';
    container.querySelector<HTMLInputElement>('[data-end]')!.value = '2026-02-02';
    apply.click();
    expect(queryCosts).toHaveBeenCalledOnce();
    expect(container.querySelector('[role=alert]')!.textContent).toContain('32');
    container.querySelector<HTMLInputElement>('[data-end]')!.value = '2026-02-01';
    apply.click();
    expect(queryCosts).toHaveBeenLastCalledWith({dateFrom:'2026-01-01',dateTo:'2026-02-01'});
    container.querySelector<HTMLButtonElement>('[data-period=month]')!.click();
    expect(queryCosts).toHaveBeenCalledTimes(3);
});
