// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {RoomView} from '@nestos/app-contracts/services';
import {roomPath} from '@nestos/app-contracts';
import {RoomChat, newSettings, settingsForm} from '@nestos/llm-ui/rooms';
import {roomPresentation} from '../src/rooms/presentation';
import {RoomPage} from '../src/rooms/page';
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
    const report = vi.fn(), chat = new RoomChat(roomPresentation(), room.id, async () => {}, report);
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
    const chat = new RoomChat(roomPresentation(), room.id, async () => {}, vi.fn());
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

it('builds multi-agent room settings from presets, supports forking same connection and validates moderator rules', async () => {
    const save = vi.fn(async () => {});
    const targets = [
        {
            kind: 'connection' as const, id: 'conn-1', name: 'Claude', defaultModelId: 'sonnet',
            models: [
                {id: 'sonnet', label: 'Sonnet', reasoningEfforts: [{id: 'off', label: 'Off'}, {id: 'low', label: 'Low'}]},
                {id: 'opus', label: 'Opus', reasoningEfforts: [{id: 'medium', label: 'Medium'}, {id: 'high', label: 'High'}]},
            ],
        },
        {
            kind: 'harness' as const, id: 'h-1', name: 'Local Harness', defaultModelId: 'codex-mini',
            models: [
                {id: 'codex-mini', label: 'Codex Mini', reasoningEfforts: [{id: 'low', label: 'Low'}]},
                {id: 'codex-max', label: 'Codex Max', reasoningEfforts: [{id: 'high', label: 'High'}]},
            ],
        },
    ];
    const form = settingsForm(roomPresentation(), newSettings(), targets, save, () => {}, true);
    document.body.append(form);
    try {
        const presetButtons = Array.from(form.querySelectorAll<HTMLButtonElement>('.room__preset'));
        expect(presetButtons.length).toBeGreaterThanOrEqual(4);
        presetButtons[0].click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(3);
        const secondMemberSelects = form.querySelectorAll('.room__member')[1].querySelectorAll('select');
        // [role, verbosity, target, model, reasoningEffort]
        secondMemberSelects[3].value = 'opus';
        secondMemberSelects[3].dispatchEvent(new Event('change'));
        expect(Array.from(secondMemberSelects[4].options).map(o => o.value)).toEqual(['', 'medium', 'high']);
        secondMemberSelects[4].value = 'high';
        secondMemberSelects[4].dispatchEvent(new Event('change'));

        const thirdMemberSelects = form.querySelectorAll('.room__member')[2].querySelectorAll('select');
        thirdMemberSelects[2].value = 'harness:h-1';
        thirdMemberSelects[2].dispatchEvent(new Event('change'));
        thirdMemberSelects[3].value = 'codex-max';
        thirdMemberSelects[3].dispatchEvent(new Event('change'));
        thirdMemberSelects[4].value = 'high';
        thirdMemberSelects[4].dispatchEvent(new Event('change'));

        const dupButtons = Array.from(form.querySelectorAll<HTMLButtonElement>('.room__member-tools button'))
            .filter(btn => btn.textContent === '派生角色' || btn.textContent === 'Fork role');
        dupButtons[1].click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(4);
        const pill64 = Array.from(form.querySelectorAll<HTMLButtonElement>('.room__pill')).find(btn => btn.textContent === '64k')!;
        pill64.click();
        const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(submit.disabled).toBe(false);
        form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
        const saved = save.mock.calls[0][0] as RoomView['settings'];
        expect(saved.speakingMode).toBe('moderator');
        expect(saved.conclusionPolicy).toBe('moderator-only');
        expect(saved.tokenBudget).toBe(64_000);
        expect(saved.members).toHaveLength(4);
        expect(saved.members[0].role).toBe('moderator');
        expect(saved.members[1]).toMatchObject({target: {kind: 'connection', id: 'conn-1'}, modelId: 'opus', reasoningEffort: 'high'});
        expect(saved.members[2]).toMatchObject({target: {kind: 'harness', id: 'h-1'}, modelId: 'codex-max', reasoningEffort: 'high'});
        expect(saved.members[3]).toMatchObject({target: {kind: 'connection', id: 'conn-1'}, modelId: 'opus', reasoningEffort: 'high'});
        expect(saved.members[1].alias).not.toBe(saved.members[3].alias);
    } finally {form.remove();}
});

it('opens the new room form directly when RoomPage has no roomId', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const page = new RoomPage({
        projectId: 'planning',
        open: async () => {},
        openNative: async () => {},
        changed: () => {},
        backend: {
            listRooms: async () => [],
            roomTargets: async () => [{kind: 'connection', id: 'c1', name: 'Claude', models: [{id: 'opus', label: 'Opus', reasoningEfforts: [{id: 'high', label: 'High'}]}]}],
            roomMentions: async () => [],
            previewRoomReferences: async () => ({digest: '', items: []}),
            readRoom: async () => room,
            changeRoom: async () => room,
        },
    });
    try {
        await page.mount(panel);
        expect(panel.querySelector('.room__form')).not.toBeNull();
        expect(panel.querySelectorAll('.room__member')).toHaveLength(1);
        expect(panel.querySelector('.room__presets')).not.toBeNull();
    } finally {await page.destroy(); panel.remove();}
});

it('provides builtin saved roles and lets users save and reuse custom member profiles', async () => {
    const save = vi.fn(async () => {});
    const targets = [{
        kind: 'connection' as const, id: 'conn-1', name: 'Claude', defaultModelId: 'sonnet',
        models: [{id: 'opus', label: 'Opus', reasoningEfforts: [{id: 'high', label: 'High'}]}],
    }];
    const form = settingsForm(roomPresentation(), newSettings(), targets, save, undefined, true);
    document.body.append(form);
    try {
        const chips = form.querySelectorAll<HTMLButtonElement>('.room__profile-chip');
        expect(chips.length).toBe(18);
        chips[1].click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(2);
        const added = form.querySelectorAll('.room__member')[1];
        const selects = added.querySelectorAll('select');
        selects[3].value = 'opus';
        selects[3].dispatchEvent(new Event('change'));
        selects[4].value = 'high';
        selects[4].dispatchEvent(new Event('change'));
        const saveProfileBtn = Array.from(added.querySelectorAll<HTMLButtonElement>('.room__member-tools button'))
            .find(btn => btn.textContent === '存为常用' || btn.textContent === 'Save profile')!;
        saveProfileBtn.click();
        expect(form.querySelectorAll('.room__profile-chip')[1].textContent).toContain('opus');
    } finally {form.remove();}
});
