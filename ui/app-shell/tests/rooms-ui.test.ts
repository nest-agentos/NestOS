// @vitest-environment jsdom
import {beforeAll, expect, it, vi} from 'vitest';
import {ensureLocaleDomain, t} from '@nestos/common';
import type {ProjectFolder, ProjectService, RoomView} from '@nestos/app-contracts/services';
import {folderBrowserPath, projectConversationsPath, remoteSessionPath, roomPath} from '@nestos/app-contracts';
import {RoomChat, RoomPage as RoomViewPage, newSettings, settingsForm} from '@nestos/llm-ui/rooms';
import {roomPresentation} from '../src/rooms/presentation';
import {RoomPage} from '../src/rooms/page';
import {roomDirectoryEntries, roomItems} from '../src/rooms/sidebar';
import {fileFirst} from '../src/projects/navigation-policy';
import {projectDirectoryActions} from '../src/projects/directory-actions';

beforeAll(async () => {await ensureLocaleDomain('room');});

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
        await vi.waitFor(() => expect(panel.querySelector('.llm-chat__part p strong')?.textContent).toBe('A decision'));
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

it('renders compact duration and token metadata for AI room messages', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const chat = new RoomChat(roomPresentation(), room.id, async () => {}, vi.fn());
    try {
        await chat.mount(panel, {send: async () => room, pause: async () => room, read: async () => room,
            mentions: async () => [], preview: async () => ({items: [], digest: 'fixture'})});
        chat.update({...room, revision: 2, messages: [{id: 'reply', speaker: 'review', text: 'Done',
            durationMs: 1800, tokens: 420, createdAt: 1700000000000}]});
        await vi.waitFor(() => expect(panel.querySelector('.room__message-metrics')?.textContent).toBe('1.8s · 420 tok'));
    } finally {await chat.destroy(); panel.remove();}
});

it('updates a member speech in place when its room revision has not changed', async () => {
    const panel=document.body.appendChild(document.createElement('main'));
    const draft={id:'speaker-turn',speaker:'review',text:'First excerpt'};
    let current:RoomView={...room,reason:'running',liveMessages:[draft]};
    let invalidate=()=>{};
    const stop=vi.fn();
    const page=new RoomViewPage({roomId:room.id,presentation:roomPresentation(),targets:async()=>[],read:async()=>current,
        observeUpdates:listener=>{invalidate=listener;return stop;},change:async()=>current,mentions:async()=>[],
        preview:async()=>({items:[],digest:'fixture'}),open:vi.fn(),openNative:vi.fn(),changed:vi.fn()});
    const row=()=>panel.querySelector<HTMLElement>('[data-message-id="speaker-turn"]');
    try {
        await page.mount(panel);
        const original=row();
        expect(original?.dataset.state).toBe('streaming');
        current={...current,liveMessages:[{...draft,text:'First excerpt and more'}]};
        invalidate();
        await vi.waitFor(()=>expect(row()?.textContent).toContain('and more'));
        expect(row()).toBe(original);
        current={...current,revision:2,reason:'concluded',liveMessages:undefined,messages:[{...draft,text:'Final reply'}]};
        invalidate();
        await vi.waitFor(()=>expect(row()?.dataset.state).toBe('complete'));
        expect(row()).toBe(original);
    } finally {await page.destroy();panel.remove();}
    expect(stop).toHaveBeenCalledOnce();
});

it('keeps Rooms at project level and sorts them alongside session resources', () => {
    const summary = {id: room.id, title: room.settings.title, createdAt: 1000, updatedAt: 2000};
    const [entry, row] = roomItems('planning', null, [summary]);
    expect(row.id).toBe(roomPath('planning', room.id));
    expect(row.parentId).toBe(entry.parentId);
    expect(entry.presentation?.subtitleDetails).toEqual([]);
    expect(row.presentation?.subtitleDetails?.map(({dateTime}) => dateTime)).toEqual([1000, 2000].map(value => new Date(value).toISOString()));
    expect(roomDirectoryEntries('planning', [summary])[0]).toMatchObject({created: 1000, modified: 2000});
    const [, legacy] = roomItems('planning', null, [{...summary, createdAt: undefined}]);
    expect(legacy.presentation?.subtitleDetails?.map(({dateTime}) => dateTime)).toEqual([new Date(2000).toISOString()]);
    const [, activity] = roomItems('planning', null, [{id: room.id, title: room.settings.title, activityAt: 3000}]);
    expect(activity.metadata.createdAt).toBe('');
    expect(activity.presentation?.subtitleDetails).toEqual([expect.objectContaining({label: t('project.lastActivity'), dateTime: new Date(3000).toISOString()})]);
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
    const commands = {rooms, conversations, session: vi.fn(async () => {}), project: vi.fn(), entry: vi.fn(), report: vi.fn()};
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
    const list = await projectDirectoryActions(projectConversationsPath(project.path), null, projects, commands, project);
    expect(list.map(({label, iconOnly}) => ({label, iconOnly}))).toEqual([
        {label: t('workbench.action.newSession'), iconOnly: false},
        {label: t('workbench.action.newSwarm'), iconOnly: false},
    ]);
    list[0]!.run();
    expect(commands.session).toHaveBeenCalledExactlyOnceWith(path);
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
        [...panel.querySelectorAll<HTMLButtonElement>('.room__actions button')].find(button => button.textContent === t('room.settings'))!.click();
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

function memberField(member: Element, key: 'room.target' | 'room.model' | 'room.reasoningEffort') {
    const field = [...member.querySelectorAll('label')].find(label => label.firstElementChild?.textContent === t(key));
    return field!.querySelector('select')!;
}

function changeMemberField(member: Element, key: Parameters<typeof memberField>[1], value: string) {
    const field = memberField(member, key);
    field.value = value;
    field.dispatchEvent(new Event('change'));
}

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
        expect(presetButtons.length).toBeGreaterThanOrEqual(17);
        expect(form.querySelectorAll('.room__preset-group')).toHaveLength(6);
        form.querySelector<HTMLButtonElement>('.room__preset[data-template="cyber-incident"]')!.click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(4);
        form.querySelector<HTMLButtonElement>('.room__preset[data-template="article-breakdown"]')!.click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(4);
        form.querySelector<HTMLButtonElement>('.room__preset[data-template="review"]')!.click();
        expect(form.querySelectorAll('.room__member')).toHaveLength(3);
        const [, second, third] = form.querySelectorAll('.room__member');
        changeMemberField(second, 'room.model', 'opus');
        expect([...memberField(second, 'room.reasoningEffort').options].map(o => o.value)).toEqual(['', 'medium', 'high']);
        changeMemberField(second, 'room.reasoningEffort', 'high');
        changeMemberField(third, 'room.target', 'harness:h-1');
        changeMemberField(third, 'room.model', 'codex-max');
        changeMemberField(third, 'room.reasoningEffort', 'high');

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

it('uses an account discussion group in a project and resolves its members to local model targets', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const discussionGroups = vi.fn(async () => ({kind: 'catalog' as const, entries: [{id: 'saved-group', revision: 1,
        group: {name: 'Our evidence panel', settings: {rules: 'Find counterexamples', maxTurns: 5, tokenBudget: 32_000},
            roles: [{alias: 'cause', displayName: 'Cause analyst', instructions: 'Check competing causes'}]}}]}));
    const changeRoom = vi.fn(async () => room);
    const page = new RoomPage({projectId: 'another-project', open: async () => {}, openNative: async () => {}, changed: () => {},
        backend: {listRooms: async () => [], roomTargets: async () => [{kind: 'connection', id: 'project-target', name: 'Current model', isDefault: true}],
            roomMentions: async () => [], previewRoomReferences: async () => ({digest: '', items: []}), readRoom: async () => room,
            changeRoom, discussionGroups}});
    try {
        await page.mount(panel);
        expect(discussionGroups).toHaveBeenCalledWith({kind: 'catalog', operationId: expect.any(String)});
        panel.querySelector<HTMLButtonElement>('[data-template="saved-group"]')!.click();
        panel.querySelector<HTMLFormElement>('.room__form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        expect(changeRoom).toHaveBeenCalledWith(expect.objectContaining({projectId: 'another-project', kind: 'save',
            settings: expect.objectContaining({title: 'Our evidence panel', rules: 'Find counterexamples',
                members: [expect.objectContaining({alias: 'cause', target: {kind: 'connection', id: 'project-target'}})]})}));
    } finally {await page.destroy(); panel.remove();}
});

it('prepares a compact public-issue team using the default connection and a shared token budget', async () => {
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
    for (const member of settings.members) expect(member).not.toHaveProperty('maxOutputTokens');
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
        changeMemberField(added, 'room.model', 'opus');
        changeMemberField(added, 'room.reasoningEffort', 'high');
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

        [...panel.querySelectorAll<HTMLButtonElement>('.room__actions button')].find(button => button.textContent === t('room.settings'))!.click();
        await vi.waitFor(() => expect(panel.querySelector('.room__form')).not.toBeNull());
        expect(panel.querySelector<HTMLElement>('.room__body')?.hidden).toBe(true);
    } finally {await page.destroy(); panel.remove();}
});

it('continues as a roster member without inserting an @mention', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const snapshot: RoomView = {...room, reason: 'concluded', revision: 2,
        messages: [{id: 'm1', speaker: 'user', text: 'Review'}, {id: 'm2', speaker: 'review', text: 'Done'}]};
    const change = vi.fn(async () => ({...snapshot, revision: 3, reason: 'running' as const, activeOperationId: 'next'}));
    const page = new RoomViewPage({roomId: room.id, read: async () => snapshot, change, targets: async () => [],
        open: vi.fn(), openNative: vi.fn(), changed: vi.fn(), mentions: async () => [],
        preview: async () => ({items: [], digest: 'fixture'}), presentation: roomPresentation()});
    try {
        await page.mount(panel);
        const input = panel.querySelector<HTMLTextAreaElement>('textarea')!;
        panel.querySelector<HTMLButtonElement>('.room__continue-as')!.click();
        await vi.waitFor(() => expect(change).toHaveBeenCalledWith(
            {kind: 'continue', speaker: 'review'}, expect.any(String), room.id,
        ));
        expect(input.value).toBe('');
    } finally {await page.destroy(); panel.remove();}
});

it('highlights every concurrent active speaker and names them in room status', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const snapshot: RoomView = {
        ...room,
        revision: 4,
        reason: 'running',
        speaker: 'review',
        activeSpeakers: ['review', 'critic'],
        settings: {...room.settings, members: [
            room.settings.members[0],
            {alias: 'critic', instructions: 'Challenge assumptions', target: {kind: 'connection', id: 'model'}},
        ]},
    };
    const page = new RoomViewPage({
        roomId: room.id,
        read: async () => snapshot,
        change: async () => snapshot,
        targets: async () => [],
        open: vi.fn(),
        openNative: vi.fn(),
        changed: vi.fn(),
        mentions: async () => [],
        preview: async () => ({items: [], digest: 'fixture'}),
        presentation: roomPresentation(),
    });
    try {
        await page.mount(panel);
        const speaking = [...panel.querySelectorAll<HTMLElement>('.room__participant[data-speaking="true"]')];
        expect(speaking.map(item => item.dataset.alias)).toEqual(['review', 'critic']);
        expect(speaking.every(item => item.dataset.turnState === 'speaking')).toBe(true);
        const status = panel.querySelector('.room__status')?.textContent ?? '';
        expect(status).toContain('@review');
        expect(status).toContain('@critic');
        expect(status).toContain('并行');
    } finally {await page.destroy(); panel.remove();}
});

it('renders branch switcher, live speaking progress, quick steering actions, message fork and adopt to blackboard', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const base: RoomView = {
        ...room,
        revision: 4,
        reason: 'running',
        speaker: 'arch',
        turns: 1,
        activeBranchId: 'main',
        branches: [
            {id: 'main', name: 'main', createdAt: 1, updatedAt: 2, messageCount: 2, artifactCount: 1, usedTokens: 1200, reason: 'running'},
            {id: 'b2', name: 'alt-plan', createdAt: 1, updatedAt: 1, messageCount: 0, artifactCount: 0, usedTokens: 0, reason: 'ready'},
        ],
        progress: {visited: ['lead'], queued: ['critic'], synthesizer: 'lead'},
        messages: [
            {id: 'm1', speaker: 'user', text: 'Compare architectures'},
            {id: 'm2', speaker: 'arch', text: '# Architecture Plan\nUse modular store.'},
        ],
        artifacts: [{name: 'Notes', content: 'Initial', author: 'lead'}],
        settings: {
            ...room.settings,
            speakingMode: 'parallel',
            members: [
                {alias: 'lead', displayName: '主持', role: 'moderator', target: {kind: 'connection', id: 'c1'}, instructions: ''},
                {alias: 'arch', displayName: '架构', target: {kind: 'connection', id: 'c1'}, instructions: ''},
                {alias: 'critic', displayName: '反方', target: {kind: 'connection', id: 'c1'}, instructions: ''},
            ],
        },
    };
    let current = base;
    const change = vi.fn(async (action: import('@nestos/llm-ui/rooms').RoomAction) => {
        if (action.kind === 'branch.switch') {
            current = {...current, revision: current.revision + 1, activeBranchId: action.branchId};
        } else if (action.kind === 'branch.create') {
            current = {...current, revision: current.revision + 1, activeBranchId: 'b3',
                branches: [...(current.branches ?? []), {id: 'b3', name: 'fork-3', createdAt: 3, updatedAt: 3, messageCount: 1, artifactCount: 1, usedTokens: 0, reason: 'ready'}]};
        } else if (action.kind === 'continue' || action.kind === 'summarize') {
            current = {...current, revision: current.revision + 1, reason: 'running', speaker: 'lead'};
        }
        return current;
    });
    const page = new RoomViewPage({
        roomId: room.id,
        read: async () => current,
        change,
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
        expect(panel.querySelector('.room__progress')?.textContent).toContain('第 2/8 轮');
        expect(panel.querySelector('[data-alias="lead"]')?.getAttribute('data-turn-state')).toBe('done');
        expect(panel.querySelector('[data-alias="arch"]')?.getAttribute('data-turn-state')).toBe('speaking');
        expect(panel.querySelector('[data-alias="critic"]')?.getAttribute('data-turn-state')).toBe('queued');

        current = {...base, revision: 5, reason: 'turn-limit', speaker: undefined, activeOperationId: undefined, progress: undefined};
        await page.activate();

        const quickButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('.room__quick-action'));
        expect(quickButtons.map(btn => btn.textContent)).toEqual(['继续讨论', '总结结论']);
        quickButtons[1].click();
        await vi.waitFor(() => expect(change).toHaveBeenCalledWith({kind: 'summarize'}, expect.any(String), room.id));

        current = {...current, revision: 7, reason: 'paused', speaker: undefined, activeOperationId: undefined};
        await page.activate();

        const trigger = panel.querySelector<HTMLButtonElement>('.room__branch-trigger')!;
        expect(trigger.textContent).toContain('main');
        trigger.click();
        expect(panel.querySelector<HTMLElement>('.room__branch-menu')?.hidden).toBe(false);
        const branchItems = panel.querySelectorAll<HTMLButtonElement>('.room__branch-select');
        branchItems[1].click();
        await vi.waitFor(() => expect(change).toHaveBeenCalledWith({kind: 'branch.switch', revision: 7, branchId: 'b2'}, expect.any(String), room.id));

        const asideToggle = panel.querySelector<HTMLButtonElement>('.room__aside-toggle')!;
        asideToggle.click();
        expect(panel.querySelector<HTMLElement>('.room__aside')?.hidden).toBe(true);
        const adoptButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).filter(btn => btn.textContent === '采纳到黑板');
        expect(adoptButtons).toHaveLength(2);
        adoptButtons[1].click();
        expect(panel.querySelector<HTMLElement>('.room__aside')?.hidden).toBe(false);
        expect(panel.querySelector<HTMLInputElement>('.room__blackboard .room__form input')?.value).toBe('Architecture Plan');

        const forkBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(btn => btn.textContent === '从此处分叉')!;
        forkBtn.click();
        await vi.waitFor(() => expect(change).toHaveBeenCalledWith(
            {kind: 'branch.create', revision: 8, forkMessageId: 'm1', inheritArtifacts: true},
            expect.any(String),
            room.id,
        ));
    } finally {await page.destroy(); panel.remove();}
});

it('opens a read-only branch blackboard comparison with added, changed, removed and unchanged artifacts', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const current: RoomView = {...room, revision: 6, reason: 'paused', activeBranchId: 'main',
        branches: [
            {id: 'main', name: 'main', createdAt: 1, updatedAt: 3, messageCount: 1, artifactCount: 3, usedTokens: 10, reason: 'paused'},
            {id: 'alt', name: 'alternate', createdAt: 2, updatedAt: 2, messageCount: 1, artifactCount: 3, usedTokens: 10, reason: 'paused'},
        ],
        messages: [{id: 'm1', speaker: 'user', text: 'Compare'}],
        artifacts: [
            {name: 'Changed', content: 'before', author: 'review'},
            {name: 'Removed', content: 'only current', author: 'review'},
            {name: 'Same', content: 'stable', author: 'review'},
        ]};
    const target: RoomView = {...current, activeBranchId: 'alt', artifacts: [
        {name: 'Added', content: 'only target', author: 'review'},
        {name: 'Changed', content: 'after', author: 'review'},
        {name: 'Same', content: 'stable', author: 'review'},
    ]};
    const read = vi.fn(async (_operationId: string, _roomId?: string, branchId?: string) => branchId === 'alt' ? target : current);
    const page = new RoomViewPage({roomId: room.id, read, change: async () => current, targets: async () => [],
        open: vi.fn(), openNative: vi.fn(), changed: vi.fn(), mentions: async () => [],
        preview: async () => ({items: [], digest: 'fixture'}), presentation: roomPresentation()});
    try {
        await page.mount(panel);
        panel.querySelector<HTMLButtonElement>('.room__branch-trigger')!.click();
        const compare = Array.from(panel.querySelectorAll<HTMLButtonElement>('.room__branch-item-tools button'))
            .find(button => button.textContent === '对比黑板')!;
        compare.click();
        await vi.waitFor(() => expect(panel.querySelector('.room-branch-diff')).not.toBeNull());
        expect(read).toHaveBeenLastCalledWith(expect.any(String), undefined, 'alt');
        expect(panel.querySelector('[data-status="added"]')?.textContent).toContain('Added');
        expect(panel.querySelector('[data-status="changed"]')?.textContent).toContain('Changed');
        expect(panel.querySelector('[data-status="removed"]')?.textContent).toContain('Removed');
        expect(panel.querySelector('[data-status="unchanged"]')?.textContent).toContain('Same');
        expect(panel.querySelector('.room-branch-diff')?.textContent).toContain('before');
        expect(panel.querySelector('.room-branch-diff')?.textContent).toContain('after');
    } finally {await page.destroy(); panel.remove();}
});

it('focuses new room creation with tabbed templates, collapsible saved roles and summarized advanced settings', () => {
    const targets = [{
        kind: 'connection' as const, id: 'conn-1', name: 'Claude', defaultModelId: 'sonnet',
        models: [{id: 'sonnet', label: 'Sonnet', reasoningEfforts: []}],
    }];
    const form = settingsForm(roomPresentation(), newSettings(), targets, async () => {}, undefined, true);
    document.body.append(form);
    try {
        const tabs = form.querySelectorAll<HTMLButtonElement>('.room__preset-tab');
        const groups = form.querySelectorAll<HTMLElement>('.room__preset-group');
        expect(tabs.length).toBe(6);
        expect(groups[0].hidden).toBe(false);
        expect(groups[1].hidden).toBe(true);
        tabs[1].click();
        expect(groups[0].hidden).toBe(true);
        expect(groups[1].hidden).toBe(false);

        const profiles = form.querySelector<HTMLElement>('.room__profiles')!;
        expect(profiles.hidden).toBe(true);
        const toggleProfiles = form.querySelector<HTMLButtonElement>('.room__section-actions .room__pill')!;
        toggleProfiles.click();
        expect(profiles.hidden).toBe(false);
        expect(toggleProfiles.getAttribute('aria-expanded')).toBe('true');

        const advanced = form.querySelector<HTMLDetailsElement>('.room__advanced')!;
        expect(advanced.open).toBe(false);
        const advancedMeta = form.querySelector('.room__advanced-meta')!;
        expect(advancedMeta.textContent).toContain('自主接力');
        expect(advancedMeta.textContent).toContain('32k');

        form.querySelector<HTMLButtonElement>('.room__preset[data-template="review"]')!.click();
        expect(profiles.hidden).toBe(true);
        expect(advancedMeta.textContent).toContain('主持人调度');
        expect(advancedMeta.textContent).toContain('48k');
        expect(advancedMeta.textContent).toContain('已设规则');
        expect(form.querySelector('.room__member-summary-avatar')?.textContent).toBeTruthy();
        expect(form.querySelector('.room__footer-meta')?.textContent).toContain('3');
    } finally {form.remove();}
});

it('distinguishes room token budget meter from compact turn count in composer indicators', async () => {
    const panel = document.createElement('main');
    document.body.append(panel);
    const chat = new RoomChat(roomPresentation(), room.id, async () => {}, vi.fn());
    try {
        await chat.mount(panel, {send: async () => room, pause: async () => room, read: async () => room,
            mentions: async () => [], preview: async () => ({items: [], digest: 'fixture'})});
        chat.update({...room, revision: 2, usedTokens: 15_170, turns: 2,
            settings: {...room.settings, tokenBudget: 64_000, maxTurns: 8}});
        await vi.waitFor(() => expect(panel.querySelectorAll('.llm-chat__input-meter')).toHaveLength(1));
        expect(panel.querySelector('.llm-chat__input-meter')?.getAttribute('aria-label')).toBe('Token 预算');
        expect(panel.querySelector('.llm-chat__input-meter-value')?.textContent).toBe('24%');
        expect(panel.querySelector('.llm-chat__input-status-value')?.textContent).toBe('2/8 轮');
        expect(panel.querySelector('.llm-chat__input-status-details')?.textContent).toContain('24%');

        chat.update({...room, revision: 3, usedTokens: 58_000, turns: 8,
            settings: {...room.settings, tokenBudget: 64_000, maxTurns: 8}});
        await vi.waitFor(() => expect(panel.querySelectorAll('.llm-chat__input-status-item[data-tone="warning"]')).toHaveLength(2));
    } finally {await chat.destroy(); panel.remove();}
});
