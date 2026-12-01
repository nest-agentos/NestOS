// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {KanbanBoardSummary, KanbanClient} from '@nestos/kanban/contracts';
import {KanbanSidebar} from '../src/kanban/sidebar';

it('opens batch verification on the matching board and selects it on a report deep link', async () => {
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
        await vi.waitFor(() => expect(row(verification)?.textContent).toContain(t('kanban.batchVerification.title')));
        expect(row('/board/Another/@verification')).toBeNull();
        row(verification)!.querySelector<HTMLElement>('[title]')!.click();
        await vi.waitFor(() => expect(navigate).toHaveBeenLastCalledWith(verification));
        row(path)!.querySelector<HTMLElement>('[title]')!.click();
        await vi.waitFor(() => expect(navigate).toHaveBeenLastCalledWith(path + '/@decision'));
        const toggle = () => row(path)!.querySelector<HTMLElement>('[data-action=toggle-folder]')!.click();
        toggle();
        await vi.waitFor(() => expect(row(verification)).toBeNull());
        toggle();
        await vi.waitFor(() => expect(row(verification)).not.toBeNull());
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(catalog).toHaveBeenCalledOnce();
        expect(batchVerification).not.toHaveBeenCalled();
    } finally {
        sidebar.destroy();
        container.remove();
    }
});
