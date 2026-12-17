// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import type {SessionBlackboardPort, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {attachSessionPanels, type SessionPanelOptions} from '../src/superadmin/session-panels';
import {notifyPanelVisibility} from '../src/lifecycle/panel-visibility';
import {mountWorkspaceLayout} from '../src/workspaces/layout';
import {workflowList} from '../src/rooms/workflow-list';

const boardLoaded = vi.hoisted(() => vi.fn());
vi.mock('../src/superadmin/BlackboardView', async importOriginal => {
    boardLoaded();
    return await importOriginal();
});

afterEach(() => {document.body.replaceChildren(); vi.clearAllMocks();});

function fixture() {
    const {layout, editor} = mountWorkspaceLayout(document.body, true);
    const host = editor.appendChild(document.createElement('section'));
    const read = vi.fn<SessionBlackboardPort['read']>(async () => undefined), off = vi.fn();
    const onChange = vi.fn<SessionBlackboardPort['onChange']>(() => off);
    const options: SessionPanelOptions = {
        sessionId: 's', branch: 'main', backend: {blackboard: {read, onChange, previewItem: vi.fn()}},
        isActive: () => true, editor: () => undefined, report: vi.fn(), openResource: vi.fn(),
    };
    return {layout, host, options, read, onChange, off};
}

it('defers managed panels until editor readiness even with cached modules and releases subscriptions on close', async () => {
    await import('../src/superadmin/managed-session');
    const {layout, host, options, read, onChange, off} = fixture();
    const release = vi.fn(), subscribe = vi.fn(() => release), listConfirmations = vi.fn(async () => []);
    const port = {onChange: subscribe, listConfirmations} as unknown as SuperadminPort;
    const close = attachSessionPanels(host, {...options, management: {port, canOperate: true, isAdmin: true}})!;
    await vi.dynamicImportSettled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(listConfirmations).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    delete layout.dataset.workspaceOpening;
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(subscribe).toHaveBeenCalledBefore(listConfirmations);
    expect(listConfirmations).toHaveBeenCalledExactlyOnceWith({sessionId: 's', limit: 30});
    expect(onChange).toHaveBeenCalledBefore(read);
    close();
    expect(release).toHaveBeenCalledOnce();
    expect(off).toHaveBeenCalledOnce();
    expect(host.childElementCount).toBe(0);
});

it('never mounts a managed session after disposal during code loading', async () => {
    const {layout, host, options, onChange} = fixture();
    delete layout.dataset.workspaceOpening;
    const port = {onChange: vi.fn(), listConfirmations: vi.fn()} as unknown as SuperadminPort;
    const close = attachSessionPanels(host, {...options, management: {port, canOperate: true, isAdmin: true}})!;
    close();
    await vi.dynamicImportSettled();
    expect(port.onChange).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(host.childElementCount).toBe(0);
});

it('skips UI for an empty board and coalesces updates across hidden workspaces', async () => {
    const {layout, host, options, read, onChange, off} = fixture();
    let active = true;
    const close = attachSessionPanels(host, {...options, isActive: () => active})!;
    expect(onChange).not.toHaveBeenCalled();
    delete layout.dataset.workspaceOpening;
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(boardLoaded).not.toHaveBeenCalled();
    expect(host.childElementCount).toBe(0);
    active = false;
    notifyPanelVisibility(host);
    for (let revision = 1; revision <= 10; revision++) onChange.mock.calls[0][0]({sessionId: 's', revision});
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(read).toHaveBeenCalledOnce();
    active = true;
    notifyPanelVisibility(host);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    close();
    expect(off).toHaveBeenCalledOnce();
});

it('does not read workflow families for a scope hidden while loading', async () => {
    const listRuns = vi.fn(async () => ({runs: [], legacyRuns: []}));
    const list = workflowList({listRuns} as unknown as import('@nestos/app-contracts/services').RoomWorkflowOperatorPort, vi.fn(), vi.fn());
    list.show('a');
    list.show();
    await vi.dynamicImportSettled();
    expect(listRuns).not.toHaveBeenCalled();
    list.show('b');
    await vi.waitFor(() => expect(listRuns).toHaveBeenCalledOnce());
    expect(listRuns.mock.calls[0]).toEqual([expect.objectContaining({projectId: 'b'})]);
    list.show();
});
