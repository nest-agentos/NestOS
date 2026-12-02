// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {ProjectFolder, SessionMonitorInterest} from '@nestos/app-contracts/services';
import {showRecentSessionPicker} from '../src/projects/recent-session-picker';

function withDialogMock(run: () => Promise<void>) {
    const prototype = HTMLDialogElement.prototype;
    const show = Object.getOwnPropertyDescriptor(prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(prototype, 'close');
    Object.defineProperty(prototype, 'showModal', {configurable: true, value(this: HTMLDialogElement) {this.open = true;}});
    Object.defineProperty(prototype, 'close', {configurable: true, value(this: HTMLDialogElement) {this.open = false;}});
    return run().finally(() => {
        if (show) Object.defineProperty(prototype, 'showModal', show); else Reflect.deleteProperty(prototype, 'showModal');
        if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close');
    });
}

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
