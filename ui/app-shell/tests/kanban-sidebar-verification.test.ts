// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {KanbanBoardSummary, KanbanClient} from '@nestos/kanban/contracts';
import {KanbanSidebar} from '../src/kanban/sidebar';

it('keeps verification inside the board when opening a report link', async () => {
    const container = document.createElement('aside');
    document.body.append(container);
    const boards = ['Team / QA', 'Another'].map((id, index) => ({id, title: id, number: index + 1}) as KanbanBoardSummary);
    const catalog = vi.fn(async () => boards), batchVerification = vi.fn(), navigate = vi.fn(async () => {});
    const sidebar = new KanbanSidebar({container, service: {catalog, batchVerification} as unknown as KanbanClient,
        navigate, create: vi.fn(), createDecision: vi.fn(), report: vi.fn()});
    const path = '/board/Team%20%2F%20QA', verification = path + '/@verification';
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
    try {
        sidebar.select(verification + '/batch-id');
        await sidebar.start();
        await vi.waitFor(()=>expect(row(path)).not.toBeNull());
        expect(row(verification)).toBeNull();
        expect(container.textContent).not.toContain(t('kanban.batchVerification.title'));
        row(path)!.querySelector<HTMLElement>('[title]')!.click();
        await vi.waitFor(()=>expect(navigate).toHaveBeenCalledWith(path+'/@decision'));
        expect(catalog).toHaveBeenCalledOnce();
        expect(batchVerification).not.toHaveBeenCalled();
    } finally {
        sidebar.destroy();
        container.remove();
    }
});
