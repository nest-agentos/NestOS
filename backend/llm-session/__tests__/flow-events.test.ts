import type { Kernel, TaskRecord } from '@nestos/durable-kernel';
import { expect, it, vi } from 'vitest';
import { FlowEventPages } from '../src/persistence/flow-events';
import { projectTaskInteractions, runTasks } from '../src/persistence/flow-run-projection';

const delta = (value: string) => ({type: 'agent.event', payload: {type: 'stream:content', delta: value}});
const request = (effectId: string) => ({type: 'agent.event', payload: {type: 'llm:request', effectId}});
const retry = (effectId: string) => ({type: 'effect.retry.scheduled', payload: {effectId}});
const task = (id: string, status = 'succeeded') => ({id, status, program: {kind: 'llm.agent'}} as TaskRecord);

it('advances overlapping refreshes in order through the final page', async () => {
    const pages = new FlowEventPages();
    const taskEventPage = vi.fn().mockResolvedValueOnce({items: [delta('a')], throughIndex: 1})
        .mockResolvedValueOnce({items: [delta('b')], throughIndex: 2});
    const kernel = {taskEventPage} as unknown as Kernel;
    await Promise.all([pages.sync(kernel, 's', [task('a', 'running')]), pages.sync(kernel, 's', [task('a')])]);
    await pages.sync(kernel, 's', [task('a')]);
    expect(taskEventPage.mock.calls.map(call => call[2].afterIndex)).toEqual([0, 1]);
    expect(pages.get('a')).toEqual([delta('ab')]);
    expect(pages.cursor('a')).toBe(2);
});

it('retains earlier exchanges, removes failed attempts and ignores late retries for other effects', async () => {
    const pages = new FlowEventPages();
    const items = [request('llm-1'), delta('a'), request('llm-2'), delta('bad'), retry('llm-2'),
        request('llm-2'), delta('b'), retry('llm-1'), delta('c')];
    const kernel = {taskEventPage: async () => ({items, throughIndex: items.length})} as unknown as Kernel;
    await pages.sync(kernel, 's', [task('a')]);
    expect(projectTaskInteractions(task('a'), pages.get('a'))[0].content).toBe('abc');
    expect(projectTaskInteractions(task('a'), items as never)[0].content).toBe('abc');
});

it('retains one display segment per member for a million deltas and limits parallel page reads', async () => {
    const pages = new FlowEventPages();
    let reads = 0, active = 0, peak = 0;
    const taskEventPage = async (_session: string, _task: string, query: {afterIndex: number}) => {
        reads++;
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        const next = query.afterIndex + 100;
        return {items: Array.from({length: 100}, () => delta('x')), throughIndex: 1000, nextAfterIndex: next < 1000 ? next : undefined};
    };
    const tasks = Array.from({length: 1000}, (_, index) => task(String(index)));
    const kernel = {taskEventPage} as unknown as Kernel;
    await pages.sync(kernel, 's', tasks);
    await pages.sync(kernel, 's', tasks);
    expect(peak).toBe(8);
    expect(reads).toBe(10_000);
    expect(tasks.every(t => pages.get(t.id).length === 1 && pages.cursor(t.id) === 1000)).toBe(true);
    expect(pages.get('999')).toEqual([delta('x'.repeat(1000))]);
});

it('finds deeply nested dispatch descendants in reverse order without recursive walks', () => {
    const root = task('0');
    const children = Array.from({length: 10_000}, (_, index) => ({...task(String(index + 1)), parentTaskId: String(index)}));
    expect(runTasks(root, [...children.reverse(), root, task('unrelated')], [])).toHaveLength(10_001);
});

it('resumes a partial read from its last completed page without replaying text', async () => {
    const pages = new FlowEventPages();
    const taskEventPage = vi.fn().mockResolvedValueOnce({items: [delta('a')], throughIndex: 2, nextAfterIndex: 1})
        .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({items: [delta('b')], throughIndex: 2});
    const kernel = {taskEventPage} as unknown as Kernel;
    await expect(pages.sync(kernel, 's', [task('a')])).rejects.toThrow('offline');
    await pages.sync(kernel, 's', [task('a')]);
    expect(taskEventPage.mock.calls.map(call => call[2].afterIndex)).toEqual([0, 1, 1]);
    expect(pages.get('a')).toEqual([delta('ab')]);
});
