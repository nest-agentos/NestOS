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
        button('新建超级会话').click();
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
