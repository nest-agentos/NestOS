// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import {WorkflowFamilyList} from '../src/rooms/workflow-family';

const run = {runId: '11111111-1111-4111-8111-111111111111', branchId: '22222222-2222-4222-8222-222222222222',
    title: 'Review', createdAt: 200, hasChildren: true};

it('restores the disclosure after failure and ignores late branch errors when a workflow list closes', async () => {
    const report = vi.fn(), listRuns = vi.fn(async () => ({runs: [run]}));
    const readBranch = vi.fn().mockRejectedValueOnce(new Error('failed')).mockRejectedValueOnce(new Error('late'));
    const list = new WorkflowFamilyList({listRuns, readBranch} as unknown as RoomWorkflowOperatorPort, vi.fn(), report);
    list.show('project');
    await vi.waitFor(() => expect(list.element.querySelector('[data-workflow-path]')).not.toBeNull());
    const button = list.element.querySelector<HTMLButtonElement>('[data-workflow-path] button[aria-expanded]')!;
    expect(readBranch).not.toHaveBeenCalled();
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.click();
    list.show();
    await Promise.resolve(); await Promise.resolve();
    expect(readBranch).toHaveBeenCalledTimes(2);
    expect(list.element.querySelector('[data-workflow-path]')).toBeNull();
    expect(report).toHaveBeenCalledOnce();
});

it('ignores obsolete errors from an earlier workflow project', async () => {
    const report = vi.fn(), listRuns = vi.fn().mockRejectedValueOnce(new Error('obsolete')).mockResolvedValueOnce({runs: [run]});
    const list = new WorkflowFamilyList({listRuns} as unknown as RoomWorkflowOperatorPort, vi.fn(), report);
    list.show('first'); list.show('second');
    await vi.waitFor(() => expect(list.element.querySelector('[data-workflow-path]')).not.toBeNull());
    expect(report).not.toHaveBeenCalled();
    list.show();
});
