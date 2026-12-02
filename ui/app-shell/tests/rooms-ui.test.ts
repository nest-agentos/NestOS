// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {ProjectFolder, ProjectService, RoomView} from '@nestos/app-contracts/services';
import {folderBrowserPath, projectConversationsPath, remoteSessionPath, roomPath} from '@nestos/app-contracts';
import {RoomChat, RoomPage as RoomViewPage, newSettings, settingsForm} from '@nestos/llm-ui/rooms';
import {roomPresentation} from '../src/rooms/presentation';
import {RoomPage} from '../src/rooms/page';
import {roomItems} from '../src/rooms/sidebar';
import {fileFirst} from '../src/projects/navigation-policy';
import {projectDirectoryActions} from '../src/projects/directory-actions';

const room: RoomView = {
    id: '8b1ca542-eefa-4df1-b021-8227a58bc6cd', revision: 1, reason: 'ready', artifacts: [], messages: [],
    usedTokens: 0, turns: 0, settings: {title: 'Review room', rules: '', maxTurns: 8, tokenBudget: 32_000,
        members: [{alias: 'review', instructions: 'Review decisions', target: {kind: 'connection', id: 'model'}}]},
};

it('reuses ChatView to submit while running and forwards its operation identity to Room', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const report = vi.fn(), chat = new RoomChat({...roomPresentation(), showDictation: false}, room.id, async () => {}, report);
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
        expect(sendButton.querySelector('svg')).not.toBeNull();
        expect(panel.querySelector<HTMLButtonElement>('[data-chat-action="dictation"]')?.hidden).toBe(true);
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
    const [entry, row] = roomItems('planning', null, [{id: room.id, title: room.settings.title, updatedAt: 2000}]);
    expect(row.id).toBe(roomPath('planning', room.id));
    expect(row.parentId).toBe(entry.parentId);
    const local = {...row, id: '/test-session', metadata: {...row.metadata, lastModified: new Date(1000).toISOString()}};
    const remote = {...row, id: remoteSessionPath('/planning', 'codex', 'remote-test'),
        metadata: {...row.metadata, lastModified: new Date(3000).toISOString()}};
    expect([local, row, remote, entry].sort((a, b) => fileFirst(a, b) ?? 0).map(item => item.id))
        .toEqual([entry.id, remote.id, row.id, local.id]);
});

it('opens the selected project’s full conversation list and Room entry from its directory', async () => {
    const project = {path: '/Projects/x1', project: {id: 'x1'}} as ProjectFolder;
    const projects = {forFolder: vi.fn()} as unknown as ProjectService;
    const rooms = vi.fn(async () => {});
    const conversations = vi.fn(async () => {});
    const commands = {rooms, conversations, session: vi.fn(), project: vi.fn(), entry: vi.fn(), report: vi.fn()};
    const path = folderBrowserPath(project.path);
    const actions = await projectDirectoryActions(path, null, projects, commands, project);
    const action = actions.find(item => item.id === 'project-rooms');
    expect(action?.iconOnly).toBe(false);
    action!.run();
    expect(rooms).toHaveBeenCalledExactlyOnceWith('x1');
    actions.find(item => item.id === 'project-conversations')!.run();
    expect(conversations).toHaveBeenCalledExactlyOnceWith(projectConversationsPath(project.path));
    expect(projects.forFolder).not.toHaveBeenCalled();
    const subfolder = await projectDirectoryActions(path + '/subfolder', null, projects, commands, project);
    expect(subfolder.some(item => item.id === 'project-conversations' || item.id === 'project-rooms')).toBe(false);
});

it('shows the provider authorization error and exposes room settings for recovery', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const readRoom = vi.fn(async () => ({...room, reason: 'failed' as const, errorCode: 'UNAUTHORIZED'}));
    const targets = vi.fn(async () => [{kind: 'connection' as const, id: 'model', name: 'Model'}]);
    const page = new RoomPage({projectId: 'planning', roomId: room.id, open: vi.fn(), openNative: vi.fn(), changed: vi.fn(),
        backend: {listRooms: vi.fn(), readRoom, changeRoom: vi.fn(), roomTargets: targets, roomMentions: vi.fn(), previewRoomReferences: vi.fn()}});
    try {
        await page.mount(panel);
        expect(panel.querySelector('.room__status')?.textContent).toContain('发言连接未通过授权');
        expect(panel.querySelector('.room__status')?.textContent).toContain('UNAUTHORIZED');
        panel.querySelector<HTMLButtonElement>('.room__actions button')!.click();
        await vi.waitFor(() => expect(panel.querySelector('.room__form')).not.toBeNull());
        expect(targets).toHaveBeenCalledOnce();
    } finally {await page.destroy(); panel.remove();}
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

it('prepares a compact public-issue team using the default connection and the two budget limits', async () => {
    const save = vi.fn(async (_settings: RoomView['settings']) => {});
    const targets = ['a', 'a-second', 'b', 'c'].map(id => ({kind: 'connection' as const, id, name: id,
        isDefault: id === 'b', providerId: id[0], defaultModelId: `standard-${id[0]}`,
        models: [{id: `standard-${id[0]}`, label: `Standard ${id[0]}`, reasoningEfforts: []}],
    }));
    const form = settingsForm(roomPresentation(), newSettings(), targets, save, undefined, true);
    form.querySelector<HTMLButtonElement>('[data-template="public-issue"]')!.click();
    const rows = [...form.querySelectorAll<HTMLDetailsElement>('.room__member')];
    expect(rows).toHaveLength(4);
    expect(rows.every(row => !row.open)).toBe(true);
    expect(rows[0].querySelector('summary')!.textContent).toContain('@evidence');
    expect(rows[0].querySelector('summary')!.textContent).toContain('Standard b');
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const settings = save.mock.calls[0][0];
    expect(settings.speakingMode).toBe('parallel');
    expect(settings.maxTurns).toBe(4);
    expect(settings.tokenBudget).toBe(200_000);
    expect(settings.members.map(({alias}) => alias)).toEqual(['evidence', 'policy', 'distribution', 'lead']);
    expect(settings.members.map(member => member.target.id)).toEqual(['b', 'b', 'b', 'b']);
    expect(settings.members.every(member => member.displayName && member.tier === undefined)).toBe(true);
    expect(settings.members.map(member => member.maxOutputTokens)).toEqual([16_384, 16_384, 16_384, 16_384]);
    expect(settings.members[3].role).toBe('moderator');
    expect(settings.members[3].instructions).toContain('综合已提供的独立意见');
});

it('reconciles an unknown room save and uses a new room identity for the next creation', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const open = vi.fn(async (_id: string) => {});
    const roomTargets = async () => [{kind: 'connection' as const, id: 'model', name: 'Model'}];
    const changeRoom = vi.fn<NonNullable<import('@nestos/app-contracts/services').ApplicationBackend['changeRoom']>>()
        .mockRejectedValueOnce(Object.assign(new Error('lost receipt'), {outcome: 'unknown'}))
        .mockImplementation(async request => ({...room, id: request.roomId}));
    const readRoom = vi.fn(async ({roomId}: import('@nestos/app-contracts/services').RoomScope) => ({...room, id: roomId, operationAccepted: true}));
    const page = new RoomPage({projectId: 'planning', open, openNative: vi.fn(), changed: vi.fn(),
        backend: {listRooms: vi.fn(), readRoom, changeRoom, roomTargets, roomMentions: vi.fn(), previewRoomReferences: vi.fn()}});
    const submit = () => {
        panel.querySelector<HTMLInputElement>('.room__form input')!.value = 'Saved room';
        panel.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    };
    try {
        await page.mount(panel);
        submit();
        await vi.waitFor(() => expect(panel.querySelector('.room__error button')).not.toBeNull());
        panel.querySelector<HTMLButtonElement>('.room__error button')!.click();
        await vi.waitFor(() => expect(panel.querySelector('form')).toBeNull());
        const first = changeRoom.mock.calls[0][0];
        expect(readRoom).toHaveBeenCalledWith({projectId: 'planning', roomId: first.roomId, operationId: first.operationId});
        expect(open).toHaveBeenCalledWith(first.roomId);
        await page.activate();
        submit();
        await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
        const second = changeRoom.mock.calls[1][0];
        expect(second.roomId).not.toBe(first.roomId);
        expect(second.operationId).not.toBe(first.operationId);
    } finally {await page.destroy(); panel.remove();}
});

it('shows and replaces a retired explicit model using the effective tier fallback', () => {
    const save = vi.fn(async (_settings: RoomView['settings']) => {});
    const form = settingsForm(roomPresentation(), {
        ...room.settings, members: [{...room.settings.members[0], modelId: 'old-model', tier: 'fast'}],
    }, [{
        kind: 'connection', id: 'model', name: 'Connection', defaultModelId: 'standard',
        tierModelIds: {standard: 'standard', fast: 'deep', optimal: 'deep'}, configuredTiers: ['standard', 'optimal'],
        models: [{id: 'standard', label: 'Standard', reasoningEfforts: []}, {id: 'deep', label: 'Deep', reasoningEfforts: []}],
    }], save);
    const summary = form.querySelector('summary')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(summary.textContent).toContain('old-model（已不可用）');
    expect(submit.disabled).toBe(true);
    const model = form.querySelector<HTMLOptionElement>('option[value="old-model"]')!.parentElement as HTMLSelectElement;
    model.value = '';
    model.dispatchEvent(new Event('change'));
    expect(summary.textContent).toContain('Deep');
    expect(submit.disabled).toBe(false);
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    expect(save.mock.calls[0][0].members[0]).toMatchObject({tier: 'fast'});
    expect(save.mock.calls[0][0].members[0]).not.toHaveProperty('modelId');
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

it('loads blackboard Markdown on demand and keeps editor text after a rejected save', async () => {
    const panel = document.createElement('main');
    const artifact = {name: 'Plan', content: '# Plan', author: 'review'};
    const snapshot = {...room, artifacts: [artifact]};
    const destroy = vi.fn(), markdown = vi.fn(async () => ({getText: () => '# Edited', destroy, focus: vi.fn()}));
    const copyMarkdown = vi.fn().mockRejectedValueOnce(new Error('clipboard denied')).mockResolvedValueOnce(undefined);
    const change = vi.fn().mockRejectedValueOnce(Object.assign(new Error('conflict'), {code: 'ROOM_CONFLICT'}))
        .mockResolvedValueOnce({...snapshot, revision: 2, artifacts: [{...artifact, content: '# Edited'}]});
    const page = new RoomViewPage({roomId: room.id, read: async () => snapshot, change, targets: async () => [],
        open: vi.fn(), openNative: vi.fn(), changed: vi.fn(), mentions: async () => [],
        preview: async () => ({items: [], digest: 'fixture'}), presentation: {...roomPresentation(), markdown, copyMarkdown}});
    document.body.append(panel);
    try {
        await page.mount(panel);
        const row = panel.querySelector<HTMLDetailsElement>('.room__blackboard details')!;
        expect(markdown).not.toHaveBeenCalled();
        row.open = true;
        await vi.waitFor(() => expect(markdown).toHaveBeenCalledWith(expect.any(HTMLElement), artifact.content, false));
        const copy = row.querySelector<HTMLButtonElement>('.room__copy-markdown')!;
        copy.click();
        await vi.waitFor(() => expect(row.querySelector('[role=status]')?.textContent).toContain('无法访问剪贴板'));
        copy.click();
        await vi.waitFor(() => expect(row.querySelector('[role=status]')?.textContent).toBe('已复制'));
        expect(copyMarkdown.mock.calls).toEqual([[artifact.content], [artifact.content]]);
        row.querySelectorAll('button')[1]!.click();
        const submit = panel.querySelector<HTMLButtonElement>('.room__blackboard button:not([type])')!;
        await vi.waitFor(() => expect(submit.disabled).toBe(false));
        submit.click();
        await vi.waitFor(() => expect(panel.querySelector('.room__error')?.textContent).toBeTruthy());
        expect(submit.isConnected).toBe(true);
        submit.click();
        await vi.waitFor(() => expect(submit.isConnected).toBe(false));
        expect(change.mock.calls[1]?.[1]).toBe(change.mock.calls[0]?.[1]);
        expect(change).toHaveBeenLastCalledWith({kind: 'artifact', name: artifact.name, content: '# Edited', revision: 1}, expect.any(String), room.id);
        expect(panel.querySelector<HTMLDetailsElement>('.room__blackboard details')?.open).toBe(true);
    } finally {await page.destroy(); panel.remove();}
    expect(destroy.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it('lists human and LLM/Harness participants, highlights active speaker, supports click-to-mention and focuses settings', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const snapshot: RoomView = {
        ...room,
        revision: 3,
        reason: 'running',
        speaker: 'arch',
        artifacts: [{name: 'Decision', content: 'Use option A', author: 'arch'}],
        settings: {
            ...room.settings,
            speakingMode: 'moderator',
            rules: 'Compare trade-offs and log consensus.',
            members: [
                {alias: 'lead', displayName: '主持', role: 'moderator', target: {kind: 'connection', id: 'c1'}, modelId: 'opus', instructions: ''},
                {alias: 'arch', displayName: '架构', target: {kind: 'harness', id: 'h1'}, reasoningEffort: 'high', instructions: ''},
            ],
        },
    };
    const page = new RoomViewPage({
        roomId: room.id,
        read: async () => snapshot,
        change: async () => snapshot,
        targets: async () => [{kind: 'connection', id: 'c1', name: 'Claude'}],
        open: vi.fn(),
        openNative: vi.fn(),
        changed: vi.fn(),
        mentions: async () => [],
        preview: async () => ({items: [], digest: 'fixture'}),
        presentation: roomPresentation(),
    });
    try {
        await page.mount(panel);
        expect(panel.querySelector('.room')?.classList.contains('room--conversation')).toBe(true);
        const participants = panel.querySelectorAll('.room__participant');
        expect(participants).toHaveLength(3);
        expect(participants[0].getAttribute('data-kind')).toBe('human');
        expect(participants[1].textContent).toContain('主持');
        expect(participants[1].textContent).toContain('opus');
        expect(participants[2].getAttribute('data-speaking')).toBe('true');
        expect(participants[2].textContent).toContain('Harness');
        expect(panel.querySelector('.room__rules')?.textContent).toContain('Compare trade-offs');
        expect(panel.querySelector('.room__artifact-author')?.textContent).toBe('架构');

        (participants[1] as HTMLButtonElement).click();
        const input = panel.querySelector<HTMLTextAreaElement>('textarea')!;
        expect(input.value).toBe('@lead ');
        (participants[1] as HTMLButtonElement).click();
        expect(input.value).toBe('@lead ');

        const asideToggle = panel.querySelector<HTMLButtonElement>('.room__aside-toggle')!;
        asideToggle.click();
        expect(panel.querySelector<HTMLElement>('.room__aside')?.hidden).toBe(true);
        asideToggle.click();
        expect(panel.querySelector<HTMLElement>('.room__aside')?.hidden).toBe(false);

        panel.querySelector<HTMLButtonElement>('.room__actions button')!.click();
        await vi.waitFor(() => expect(panel.querySelector('.room__form')).not.toBeNull());
        expect(panel.querySelector<HTMLElement>('.room__body')?.hidden).toBe(true);
    } finally {await page.destroy(); panel.remove();}
});
