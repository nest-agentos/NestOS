// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {ProjectFolder, SessionMonitorInterest} from '@nestos/app-contracts/services';
import {showRecentSessionPicker} from '../src/projects/recent-session-picker';
import {withDialogMock} from './helpers/dialog-mock';

it('loads the chosen projects and shows only the sessions the user checks', () => withDialogMock(async () => {
    const controller = new AbortController();
    const projects = ['A', 'B', 'C'].map(name => ({name, project: {id: name}} as ProjectFolder));
    const read = vi.fn(async () => ({failures: [], sessions: [
        {path: '/first', title: 'Latest', projectId: 'B', activityAt: 200},
        {path: '/second', title: 'Earlier', projectId: 'A', activityAt: 100},
    ]}));
    const transcript = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId}) => ({
        sessionId, page: {title: sessionId, phase: 'idle' as const, branch: 'main', output: []},
    })));
    showRecentSessionPicker({projects, signal: controller.signal, read, transcript, observe: () => () => {}, open: async () => {}, report: vi.fn()});
    try {
        const dialog = document.querySelector('dialog')!;
        const [first, second] = dialog.querySelectorAll<HTMLInputElement>('fieldset input');
        first.click(); second.click();
        dialog.querySelector<HTMLButtonElement>('[data-action="list-recent"]')!.click();
        await vi.waitFor(() => expect(dialog.querySelectorAll('ol li')).toHaveLength(2));
        expect(read).toHaveBeenCalledExactlyOnceWith(['A', 'B']);
        expect(dialog.querySelector('ol li')?.textContent).toContain('Latest');
        dialog.querySelectorAll<HTMLInputElement>('ol input')[1].click();
        const start = dialog.querySelector<HTMLButtonElement>('[data-action="start-monitor"]')!;
        expect(start.textContent).toBe(t('workbench.monitor.startMonitor', {count: 1}));
        start.click();
        await vi.waitFor(() => expect(transcript).toHaveBeenCalledExactlyOnceWith([{sessionId: 'second'}]));
    } finally {
        controller.abort();
    }
}));

it('auto-loads initial projects, displays phase badges, supports one-click active monitor and back to picker', () => withDialogMock(async () => {
    const controller = new AbortController();
    const projects = ['Alpha', 'Beta'].map(name => ({name, project: {id: name}} as ProjectFolder));
    const read = vi.fn(async () => ({failures: [], sessions: [
        {path: '/blocked', title: 'Needs approval', projectId: 'Alpha', activityAt: 300, phase: 'waiting-approval' as const},
        {path: '/running', title: 'Working', projectId: 'Alpha', activityAt: 200, phase: 'running' as const},
        {path: '/done', title: 'Finished', projectId: 'Alpha', activityAt: 100, phase: 'completed' as const},
    ]}));
    const transcript = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId}) => ({
        sessionId, page: {title: sessionId, phase: 'running' as const, branch: 'main', output: []},
    })));
    showRecentSessionPicker({projects, initialProjectIds: ['Alpha'], signal: controller.signal, read, transcript, observe: () => () => {}, open: async () => {}, report: vi.fn()});
    try {
        const dialog = document.querySelector('dialog')!;
        await vi.waitFor(() => expect(dialog.querySelectorAll('ol li')).toHaveLength(3));
        expect(read).toHaveBeenCalledExactlyOnceWith(['Alpha']);
        expect(dialog.querySelector('[data-phase="waiting-approval"]')?.textContent).toContain(t('workbench.monitor.waiting-approval'));

        const monitorActive = dialog.querySelector<HTMLButtonElement>('[data-action="monitor-active"]')!;
        expect(monitorActive.hidden).toBe(false);
        monitorActive.click();

        await vi.waitFor(() => expect(dialog.dataset.mode).toBe('monitor'));
        await vi.waitFor(() => expect(transcript).toHaveBeenCalledExactlyOnceWith([{sessionId: 'blocked'}, {sessionId: 'running'}]));

        dialog.querySelector<HTMLButtonElement>('[data-action="back"]')!.click();
        expect(dialog.dataset.mode).toBe('picker');
        expect(dialog.querySelectorAll('ol input:checked')).toHaveLength(2);
    } finally {
        controller.abort();
    }
}));

it('restores directly to monitor mode when saved sessions exist, and returns to picker when cleared', () => withDialogMock(async () => {
    const controller = new AbortController();
    const projects = ['Alpha', 'Beta'].map(name => ({name, project: {id: name}} as ProjectFolder));
    const read = vi.fn(async () => ({failures: [], sessions: [
        {path: '/s1', title: 'Saved 1', projectId: 'Alpha', activityAt: 300, phase: 'running' as const},
        {path: '/s2', title: 'Other 2', projectId: 'Alpha', activityAt: 200, phase: 'idle' as const},
    ]}));
    const transcript = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId}) => ({
        sessionId, page: {title: sessionId, phase: 'running' as const, branch: 'main', output: [{id: '1', text: `Live ${sessionId}`}]},
    })));
    const states: Array<{sessions: Array<{sessionId: string}>; dense?: boolean}> = [];
    const handle = showRecentSessionPicker({
        projects,
        initialState: {
            projectIds: ['Alpha'],
            sessions: [{sessionId: 's1', path: '/s1', title: 'Saved 1', projectId: 'Alpha', projectName: 'Alpha'}],
            dense: true,
        },
        onStateChange: state => states.push(state),
        signal: controller.signal,
        read, transcript, observe: () => () => {}, open: async () => {}, report: vi.fn(),
    });
    try {
        const dialog = document.querySelector('dialog')!;
        expect(dialog.dataset.mode).toBe('monitor');
        expect(read).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(transcript).toHaveBeenCalledExactlyOnceWith([{sessionId: 's1'}]));
        expect(dialog.querySelector<HTMLElement>('.session-monitor')?.dataset.density).toBe('compact');

        // Dismissing the last monitored card persists an empty list and transitions to picker mode
        dialog.querySelector<HTMLButtonElement>('.session-monitor__dismiss')!.click();
        expect(states.at(-1)?.sessions).toEqual([]);
        expect(dialog.dataset.mode).toBe('picker');
        await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(['Alpha']));
        await vi.waitFor(() => expect(dialog.querySelectorAll('ol li')).toHaveLength(2));
        expect(dialog.querySelectorAll('ol input:checked')).toHaveLength(0);
        handle?.close();
    } finally {
        controller.abort();
    }
}));

it('persists and sanitizes monitor state lazily via SessionMonitorStateStore', async () => {
    const {SessionMonitorStateStore, SESSION_MONITOR_STATE_DOCUMENT} = await import('../src/projects/session-monitor-state');
    const docs: Record<string, unknown> = {
        [SESSION_MONITOR_STATE_DOCUMENT]: {
            projectIds: ['p1', 'p1', ''],
            sessions: [
                {sessionId: 'a', path: '/a', title: 'A', projectId: 'p1'},
                {sessionId: 'a', path: '/a', title: 'Duplicate'},
                {bad: true},
            ],
            dense: true,
        },
    };
    const readUiDocuments = vi.fn(async () => docs);
    const writeUiDocuments = vi.fn(async (patch: Record<string, unknown>) => Object.assign(docs, patch));
    const store = new SessionMonitorStateStore({readUiDocuments, writeUiDocuments});

    const first = await store.load();
    expect(first).toEqual({projectIds: ['p1'], sessions: [{sessionId: 'a', path: '/a', title: 'A', projectId: 'p1'}], dense: true});
    await store.load();
    expect(readUiDocuments).toHaveBeenCalledTimes(1);

    await store.save({projectIds: ['p1'], sessions: [], dense: false, attentionFirst: true});
    expect(writeUiDocuments).toHaveBeenCalledExactlyOnceWith({
        [SESSION_MONITOR_STATE_DOCUMENT]: {projectIds: ['p1'], sessions: [], dense: false, attentionFirst: true},
    });
    expect(await store.load()).toEqual({projectIds: ['p1'], sessions: [], dense: false, attentionFirst: true});
});

it.each([
    {activeProjectIds: [], expected: ['A', 'B']},
    {activeProjectIds: ['B', 'missing'], expected: ['B']},
])('opens live sessions for $activeProjectIds without replacing the saved selection', ({activeProjectIds, expected}) => withDialogMock(async () => {
    const controller = new AbortController(), onStateChange = vi.fn();
    const projects = ['A', 'B'].map(name => ({name, project: {id: name}} as ProjectFolder));
    const readActive = vi.fn(async () => ({failures: [{projectId: 'B', code: 'ETIMEDOUT'}], sessions: [
        {path: '/new', projectId: 'B', title: 'New', phase: 'running' as const, activityAt: 1},
        {path: '/old', projectId: 'B', title: 'Done', phase: 'completed' as const, activityAt: 2},
        {path: '/blocked', projectId: 'B', title: 'Blocked', phase: 'blocked' as const, activityAt: 0},
    ]}));
    const transcript = vi.fn(async () => []);
    showRecentSessionPicker({projects, signal: controller.signal, read: vi.fn(), readActive, activeProjectIds, onStateChange, transcript,
        initialState: {projectIds: ['A'], sessions: [{sessionId: 'saved', path: '/saved', title: 'Saved', projectId: 'A'}]},
        observe: () => () => {}, open: async () => {}, report: vi.fn()});
    try {
        const dialog = document.querySelector('dialog')!;
        await vi.waitFor(() => expect(transcript).toHaveBeenCalledExactlyOnceWith([{sessionId: 'blocked'}, {sessionId: 'old'}, {sessionId: 'new'}]));
        expect(readActive).toHaveBeenCalledExactlyOnceWith(expected);
        expect(dialog.querySelector('.recent-session-picker__notice')?.textContent).toContain('ETIMEDOUT');
        dialog.querySelector<HTMLButtonElement>('[data-action="my-sessions"]')!.click();
        await vi.waitFor(() => expect(transcript).toHaveBeenLastCalledWith([{sessionId: 'saved'}]));
        expect(onStateChange).not.toHaveBeenCalled();
    } finally {controller.abort();}
}));

it('offers recent sessions after an empty overview and ignores late discovery', () => withDialogMock(async () => {
    const controller = new AbortController(), read = vi.fn(async () => ({sessions: [], failures: []}));
    const projects = [{name: 'A', project: {id: 'A'}} as ProjectFolder];
    const readActive = vi.fn(read).mockResolvedValueOnce({sessions: [], failures: []});
    const transcript = vi.fn(async () => []);
    showRecentSessionPicker({projects, initialProjectIds: ['A'], signal: controller.signal, read, readActive, transcript,
        observe: () => () => {}, open: async () => {}, report: vi.fn()});
    try {
        const dialog = document.querySelector('dialog')!;
        await vi.waitFor(() => expect(dialog.textContent).toContain(t('workbench.monitor.noActive')));
        dialog.querySelector<HTMLButtonElement>('[data-action="choose-recent"]')!.click();
        expect(read).toHaveBeenCalledExactlyOnceWith(['A']);
        dialog.querySelector<HTMLButtonElement>('[data-action="active-sessions"]')!.click();
        dialog.querySelector<HTMLButtonElement>('[data-action="my-sessions"]')!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(dialog.dataset.mode).toBe('picker');
        expect(dialog.querySelector('[data-action="choose-recent"]')).toBeNull();
        expect(transcript).not.toHaveBeenCalled();
    } finally {controller.abort();}
}));

it('retries discovery failures and shows at most 24 active cards', () => withDialogMock(async () => {
    const controller = new AbortController();
    const projects = [{name: 'A', project: {id: 'A'}} as ProjectFolder];
    const readActive = vi.fn(async () => ({failures: [], sessions: Array.from({length: 25}, (_, i) => ({
        path: '/s' + i, projectId: 'A', title: 'Active ' + i, phase: 'running' as const, activityAt: 1,
    }))})).mockRejectedValueOnce({code: 'ETIMEDOUT'});
    showRecentSessionPicker({projects, signal: controller.signal, read: vi.fn(), readActive, transcript: async () => [],
        observe: () => () => {}, open: async () => {}, report: vi.fn()});
    try {
        const dialog = document.querySelector('dialog')!;
        await vi.waitFor(() => expect(dialog.textContent).toContain('ETIMEDOUT'));
        dialog.querySelector<HTMLButtonElement>('.recent-session-picker__notice button')!.click();
        await vi.waitFor(() => expect(dialog.querySelectorAll('.session-monitor__card')).toHaveLength(24));
        expect(dialog.querySelector('.recent-session-picker__notice')?.textContent).toContain('24');
        expect(readActive).toHaveBeenCalledTimes(2);
    } finally {controller.abort();}
}));
