// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {chatReferenceToken, ResourceCommand} from '@nestos/app-contracts';
import {workbenchHash} from '@nestos/app-contracts/routing';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import type {SuperadminPort} from '@nestos/app-contracts/superadmin';
import {ConversationNavigation, conversationHandoffResource, conversationNavigationCommand} from '../src/navigation/conversation-navigation';
import {ResourcesView} from '../src/superadmin/ResourcesView';
import {parseWorkspaceHash} from '../src/navigation/workspace-hash';
import {composerNavigation, navigationCommandEntries} from '../../llm-ui-adapter/src/shell/composer-navigation';
import {composeCommandCatalogs, createChatView, createOperationLedger, type ConversationSnapshot, type InputPluginContext} from '@nestos/llm-ui';

const project = {path: '/p', name: 'Project', project: {id: 'p'}} as ProjectFolder;
const commandSignal = () => new AbortController().signal;
afterEach(() => document.body.replaceChildren());

function fixture(allowed = true, projects = [project]) {
    const capabilities = vi.fn(async () => ({canView: allowed}));
    const openSession = vi.fn<(...args: [string]) => Promise<unknown>>(async () => ({}));
    const superadmin = {capabilities, openSession} as unknown as SuperadminPort;
    const navigate = vi.fn(async () => {});
    const onAdminVisibility = vi.fn();
    const execute = vi.fn().mockResolvedValue([
        {kind: 'session', id: chatReferenceToken({kind: 'session', id: 'one'}), label: 'Local conversation'},
        {kind: 'session', id: chatReferenceToken({kind: 'session', id: 'one', mode: 'brief'}), label: 'Local conversation', brief: true},
    ]);
    const readRecentProjectSessions = vi.fn<NonNullable<import('@nestos/app-contracts/services').ApplicationBackend['readRecentProjectSessions']>>(async () => ({sessions: [], failures: []}));
    const navigation = new ConversationNavigation({backend: {superadmin, readRecentProjectSessions}, projects: async () => projects,
        navigate, onAdminVisibility, commands: {execute} as never});
    return {navigation, navigate, onAdminVisibility, capabilities, openSession, execute, readRecentProjectSessions};
}

it('matches whole navigation commands without consuming similar harness commands or multiline prompts', () => {
    expect(conversationNavigationCommand(' /session Budget ')).toEqual({action: 'session', query: 'Budget'});
    expect(conversationNavigationCommand('/admin')).toEqual({action: 'admin', query: ''});
    for (const text of ['/session:status', '/session\nWrite a report', '/administrator', '/admin sudo', 'See /session']) {
        expect(conversationNavigationCommand(text)).toBeUndefined();
    }
});

it('checks management access and restores the previous management conversation', async () => {
    const {navigation, capabilities, openSession, navigate} = fixture();
    navigation.rememberAdminSession('/management?branch=planning');
    navigation.rememberAdminSession('resources');
    const consume = vi.fn();
    await navigation.composer(false).resolve('/admin')!(commandSignal(), consume);
    expect(capabilities).toHaveBeenCalledOnce();
    expect(openSession).toHaveBeenCalledExactlyOnceWith('management');
    expect(consume).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({target: 'chat', resourceId: '/management?branch=planning'});
});

it('opens the management list when the previous session was removed', async () => {
    const {navigation, openSession, navigate} = fixture();
    navigation.rememberAdminSession('removed');
    openSession.mockRejectedValueOnce(Object.assign(Error('Missing'), {code: 'EACCES', remoteCode: 'SUPERADMIN_SESSION_REQUIRED'}));
    await navigation.composer(false).resolve('/admin')!(commandSignal(), vi.fn());
    const root = parseWorkspaceHash('#/workbench/root', '');
    expect(root).toEqual(parseWorkspaceHash('#/superadmin/sessions', ''));
    expect(navigate).toHaveBeenCalledWith({target: 'chat', resourceId: root.resource});
    expect(parseWorkspaceHash('#/superadmin/abc%3Fbranch%3Dmain', '')).toEqual(parseWorkspaceHash('#/workbench/root/sessions/abc?branch=main', ''));
});

it('does not navigate or consume input when management access is denied', async () => {
    const {navigation, openSession, navigate, onAdminVisibility} = fixture(false);
    navigation.rememberAdminSession('management');
    const consume = vi.fn();
    await expect(navigation.composer(false).resolve('/admin')!(commandSignal(), consume)).rejects.toMatchObject({code: 'ADMIN_ACCESS_DENIED'});
    expect(onAdminVisibility).toHaveBeenCalledWith(false);
    expect(openSession).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
});

it('ignores authorization results that arrive after the source view has been suspended', async () => {
    const {navigation, navigate, openSession} = fixture();
    navigation.rememberAdminSession('management');
    const controller = new AbortController();
    const request = navigation.composer(false).resolve('/admin')!(controller.signal, vi.fn());
    controller.abort();
    await expect(request).rejects.toHaveProperty('name', 'AbortError');
    expect(navigate).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalled();
});

it('opens only the chosen project session, with one title search and no recent lookup', async () => {
    const {navigation, navigate, execute, readRecentProjectSessions} = fixture();
    expect(navigation.composer(true).commands.map(command => command.name)).toEqual(['session']);
    const proto = HTMLDialogElement.prototype;
    const previous = Object.getOwnPropertyDescriptors(proto);
    Object.defineProperties(proto, {
        showModal: {configurable: true, value(this: HTMLDialogElement) {this.open = true;}},
        close: {configurable: true, value(this: HTMLDialogElement) {this.open = false; this.dispatchEvent(new Event('close'));}},
    });
    try {
        await navigation.composer(true).resolve('/session Budget')!(commandSignal(), vi.fn());
        expect(execute).toHaveBeenCalledExactlyOnceWith(ResourceCommand.SessionSearch, {scope: {navigation: 'projects', projectId: 'p'}, query: 'Budget'});
        expect(readRecentProjectSessions).not.toHaveBeenCalled();
        expect(navigate).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(document.querySelectorAll('dialog li button')).toHaveLength(1));
        document.querySelector<HTMLButtonElement>('dialog li button')!.click();
        await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith({target: 'chat', resourceId: 'one', options: {newTab: true}}));
        await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
    } finally {
        Reflect.deleteProperty(proto, 'showModal');
        Reflect.deleteProperty(proto, 'close');
        Object.defineProperties(proto, previous);
    }
});

it('only offers returning in a target session with a remembered management origin', async () => {
    const {navigation, navigate, capabilities} = fixture();
    const normal = navigation.composer(false), management = navigation.composer(true), changed = vi.fn();
    const stop = normal.subscribe?.(changed);
    expect(normal.commands).toEqual([]);
    await expect(normal.resolve('/admin')!(commandSignal(), vi.fn())).rejects.toMatchObject({code: 'CONVERSATION_COMMAND_UNAVAILABLE'});
    navigation.rememberAdminSession('/management?branch=planning');
    expect(normal.commands.map(command => command.name)).toEqual(['admin']);
    expect(management.commands.map(command => command.name)).toEqual(['session']);
    expect(changed).toHaveBeenCalledOnce();
    await expect(normal.resolve('/session')!(commandSignal(), vi.fn())).rejects.toMatchObject({code: 'CONVERSATION_COMMAND_UNAVAILABLE'});
    await expect(management.resolve('/admin')!(commandSignal(), vi.fn())).rejects.toMatchObject({code: 'CONVERSATION_COMMAND_UNAVAILABLE'});
    expect(capabilities).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    stop?.();
});

it('shows recent activity from all authorized projects in one read when /session has no argument', async () => {
    const other = {path: '/other', name: 'Other', project: {id: 'other'}} as ProjectFolder;
    const {navigation, navigate, readRecentProjectSessions} = fixture(true, [project, other]);
    readRecentProjectSessions.mockResolvedValue({sessions: [
        {path: '/newer', title: 'Newer', projectId: 'other', activityAt: 2},
        {path: '/older', title: 'Older', projectId: 'p', activityAt: 1},
    ], failures: []});
    const proto = HTMLDialogElement.prototype;
    const previous = Object.getOwnPropertyDescriptors(proto);
    Object.defineProperties(proto, {
        showModal: {configurable: true, value(this: HTMLDialogElement) {this.open = true;}},
        close: {configurable: true, value(this: HTMLDialogElement) {this.open = false; this.dispatchEvent(new Event('close'));}},
    });
    try {
        await navigation.composer(true).resolve('/session')!(commandSignal(), vi.fn());
        expect(readRecentProjectSessions).toHaveBeenCalledExactlyOnceWith(['p', 'other'], {summaryOnly: true});
        await vi.waitFor(() => expect([...document.querySelectorAll('dialog li button')].map(node => node.textContent))
            .toEqual(['NewerOther', 'OlderProject']));
        document.querySelector<HTMLButtonElement>('dialog li button')!.click();
        await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith({target: 'chat', resourceId: '/newer', options: {newTab: true}}));
    } finally {
        Reflect.deleteProperty(proto, 'showModal');
        Reflect.deleteProperty(proto, 'close');
        Object.defineProperties(proto, previous);
    }
});

it('consumes navigation before send, preserves later text and leaves regular prompts available', async () => {
    let text = '/admin', consume: (() => void) | undefined;
    const run = vi.fn(async (_signal: AbortSignal, clear: () => void) => {consume = clear;});
    const [plugin] = composerNavigation({commands: [], resolve: value => conversationNavigationCommand(value) ? run : undefined});
    const setText = vi.fn();
    plugin.activate({getText: () => text, setText} as unknown as InputPluginContext);
    expect(plugin.onBeforeSend?.('/session:status')).toBeUndefined();
    expect(plugin.onBeforeSend?.(text)).toBe(false);
    expect(plugin.onBeforeSend?.(text)).toBe(false);
    expect(run).toHaveBeenCalledOnce();
    text = 'Later draft';
    consume!();
    expect(setText).not.toHaveBeenCalled();
    plugin.deactivate();
    await Promise.resolve();
});

it('resolves a typed navigation command through the shared chat composer before transport dispatch', async () => {
    const run = vi.fn(async (_signal: AbortSignal, consume: () => void) => consume());
    const navigation = {commands: [{name: 'session', description: 'Switch conversation'}],
        resolve: (text: string) => conversationNavigationCommand(text) ? run : undefined};
    const snapshot: ConversationSnapshot = {viewId: 'view', conversationId: 'test', revision: 0, title: 'Current',
        messages: [], interactions: [], execution: 'idle', connection: 'online', loading: false, hasEarlier: false, allowed: ['send', 'command'],
        commands: composeCommandCatalogs([{source: {id: 'navigation', label: 'Navigation'}, commands: navigationCommandEntries(navigation)}])};
    const send = vi.fn(), command = vi.fn(), host = document.createElement('div');
    const view = await createChatView(host, {source: {getSnapshot: () => snapshot, subscribe: () => () => {}},
        operations: createOperationLedger(), actions: {send, command, reconcile: async operationId => ({status: 'unknown', operationId})}, plugins: composerNavigation(navigation)});
    try {
        view.setText('/session Budget');
        await view.submit();
        expect(run).toHaveBeenCalledOnce();
        expect(view.getDraft().text).toBe('');
        expect(command).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    } finally {await view.destroy();}
});

it('submits a complete navigation command on Enter before command completion', async () => {
    const run = vi.fn(async (_signal: AbortSignal, consume: () => void) => consume());
    const navigation = {commands: [{name: 'session', description: 'Switch conversation'}],
        resolve: (text: string) => conversationNavigationCommand(text) ? run : undefined};
    const snapshot: ConversationSnapshot = {viewId: 'view', conversationId: 'test', revision: 0, title: 'Current',
        messages: [], interactions: [], execution: 'idle', connection: 'online', loading: false, hasEarlier: false, allowed: ['send', 'command'],
        commands: composeCommandCatalogs([{source: {id: 'navigation', label: 'Navigation'}, commands: navigationCommandEntries(navigation)}])};
    const send = vi.fn(), command = vi.fn(), host = document.body.appendChild(document.createElement('div'));
    const view = await createChatView(host, {source: {getSnapshot: () => snapshot, subscribe: () => () => {}},
        operations: createOperationLedger(), actions: {send, command, reconcile: async operationId => ({status: 'unknown', operationId})}, plugins: composerNavigation(navigation)});
    try {
        view.setText('/session');
        host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
        expect(run).toHaveBeenCalledOnce();
        expect(view.getDraft().text).toBe('');
        expect(command).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    } finally {await view.destroy();}
});

it('offers conversation-based decision creation only while allowed and routes real discussion links', async () => {
    const root = document.body.appendChild(document.createElement('div')), onStartDecision = vi.fn(async () => {}), onOpenRoute = vi.fn();
    const summary = (kind: 'kanban-board' | 'kanban-decision', id: string) => ({ref: {kind, id, scope: 'user:a'}, title: id});
    const inspectResource = vi.fn(async () => ({details: {decisionSessionUrl: workbenchHash('/discussion')}}));
    let allowed = true;
    const view = new ResourcesView(root, {superadmin: {inspectResource} as unknown as SuperadminPort, canOperate: () => allowed, onProposed: vi.fn(), onStartDecision, onOpenRoute});
    view.seed({items: [
        {...summary('kanban-board', 'board'), availableActions: ['kanban.decision.discuss']},
        {...summary('kanban-decision', 'decision'), availableActions: [], url: '#/kanban/decision', metadata: {discussionSessionId: '/discussion', activeSessionId: '/runner'}},
    ], scanned: 2, complete: true, countExact: true, totalCount: 2, authorizationRevision: 1});
    view.render();
    const create = root.querySelector<HTMLButtonElement>('[data-res-start-decision]')!;
    create.click();
    expect(onStartDecision).toHaveBeenCalledExactlyOnceWith('board');
    root.querySelector<HTMLAnchorElement>('[data-res-session]')!.click();
    await vi.waitFor(() => expect(onOpenRoute).toHaveBeenCalledExactlyOnceWith(workbenchHash('/discussion')));
    expect(inspectResource).toHaveBeenCalledExactlyOnceWith({kind: 'kanban-decision', id: 'decision', scope: 'user:a'});
    expect(conversationHandoffResource(workbenchHash('/discussion'))).toBe('/discussion');
    expect(conversationHandoffResource('#/workbench/%2F')).toBeUndefined();
    allowed = false;
    view.render();
    expect(root.querySelector('[data-res-start-decision]')).toBeNull();
    root.remove();
});
