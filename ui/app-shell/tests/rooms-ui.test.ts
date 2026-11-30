// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {RoomView} from '@nestos/app-contracts/services';
import {roomPath} from '@nestos/app-contracts';
import {RoomChat} from '../src/rooms/chat';
import {roomItems} from '../src/rooms/sidebar';
import {fileFirst} from '../src/projects/navigation-policy';

const room: RoomView = {
    id: '8b1ca542-eefa-4df1-b021-8227a58bc6cd', revision: 1, reason: 'ready', artifacts: [], messages: [],
    usedTokens: 0, turns: 0, settings: {title: 'Review room', rules: '', maxTurns: 8, tokenBudget: 32_000,
        members: [{alias: 'review', instructions: 'Review decisions', target: {kind: 'connection', id: 'model'}}]},
};

it('reuses ChatView to submit while running and forwards its operation identity to Room', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const report = vi.fn(), chat = new RoomChat(room.id, async () => {}, report);
    const activeOperationId = 'existing-turn';
    const updating = {...room, revision: 2, reason: 'running' as const, activeOperationId,
        messages: [{id: 'reply', speaker: 'review', text: '**A decision**'}]};
    const send = vi.fn(async (text: string, id: string) => {
        const snapshot = {...updating, revision: 3, messages: [...updating.messages, {id, speaker: 'user', text}]};
        chat.update(snapshot);
        return snapshot;
    });
    const pause = vi.fn(async () => ({...room, revision: 4, reason: 'paused' as const}));
    try {
        await chat.mount(panel, {send, pause, read: async () => room, mentions: async () => [], preview: async () => ({items: [], digest: 'fixture'})});
        chat.update(updating);
        const input = panel.querySelector('textarea')!;
        const sendButton = panel.querySelector<HTMLButtonElement>('[data-chat-action="send"]')!;
        expect(sendButton).toBeDefined();
        input.value = '@review Follow this';
        input.dispatchEvent(new Event('input', {bubbles: true}));
        expect(sendButton.disabled).toBe(false);
        sendButton.click();
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith('@review Follow this', expect.any(String), undefined));
        await vi.waitFor(() => expect(input.value).toBe(''));
        expect(panel.textContent).toContain('@review');
        panel.querySelector<HTMLButtonElement>('[data-chat-action="cancel"]')!.click();
        await vi.waitFor(() => expect(pause).toHaveBeenCalledWith(activeOperationId, expect.any(String)));
        expect(report).not.toHaveBeenCalled();
    } finally {await chat.destroy(); panel.remove();}
});

it('keeps Rooms at project level and sorts them alongside session resources', () => {
    const [entry, row] = roomItems('planning', null, [{id: room.id, title: room.settings.title}]);
    expect(row.id).toBe(roomPath('planning', room.id));
    expect(row.parentId).toBe(entry.parentId);
    expect(() => fileFirst(row, {...row, id: '/test-session'})).not.toThrow();
});

it('offers only live @ candidates and refreshes their validity on the next lookup', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const chat = new RoomChat(room.id, async () => {}, vi.fn());
    const mentions = vi.fn().mockResolvedValueOnce([{id: 'review', kind: 'connection', label: '@review', insertText: '@review '}]).mockResolvedValue([]);
    try {
        await chat.mount(panel, {send: async () => room, pause: async () => room, read: async () => room, mentions, preview: async () => ({items: [], digest: 'fixture'})});
        chat.update({...room, settings: {...room.settings, members: [...room.settings.members,
            {alias: 'stale', instructions: '', target: {kind: 'harness', id: 'stale'}}]}});
        const input = panel.querySelector('textarea')!;
        const type = (text: string) => {
            input.value = text;
            input.setSelectionRange(text.length, text.length);
            input.dispatchEvent(new Event('input', {bubbles: true}));
        };
        const candidate = (label: string) => Array.from(panel.querySelectorAll('button')).find(node => node.textContent?.endsWith(label));
        type('@');
        await vi.waitFor(() => expect(candidate('@review')).toBeDefined());
        expect(candidate('@stale')).toBeUndefined();
        type('@review');
        await vi.waitFor(() => expect(mentions).toHaveBeenCalledTimes(2));
        expect(candidate('@review')).toBeUndefined();
    } finally {await chat.destroy(); panel.remove();}
});
