// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {ProjectFolder, SessionMonitorInterest} from '@nestos/app-contracts/services';
import {showRecentSessionPicker} from '../src/projects/recent-session-picker';

it('loads the chosen projects and shows only the sessions the user checks', async () => {
    const prototype = HTMLDialogElement.prototype;
    const show = Object.getOwnPropertyDescriptor(prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(prototype, 'close');
    Object.defineProperty(prototype, 'showModal', {configurable: true, value(this: HTMLDialogElement) {this.open = true;}});
    Object.defineProperty(prototype, 'close', {configurable: true, value(this: HTMLDialogElement) {this.open = false;}});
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
        const buttons = () => Array.from(dialog.querySelectorAll('button'));
        const [first, second] = dialog.querySelectorAll<HTMLInputElement>('fieldset input');
        first.click(); second.click();
        buttons().find(button => button.textContent === t('workbench.monitor.listRecent'))!.click();
        await vi.waitFor(() => expect(dialog.querySelectorAll('ol li')).toHaveLength(2));
        expect(read).toHaveBeenCalledExactlyOnceWith(['A', 'B']);
        expect(dialog.querySelector('ol li')?.textContent).toContain('Latest');
        dialog.querySelectorAll<HTMLInputElement>('ol input')[1].click();
        buttons().find(button => button.textContent === t('workbench.monitor.showSelected', {limit: 24}))!.click();
        await vi.waitFor(() => expect(transcript).toHaveBeenCalledExactlyOnceWith([{sessionId: 'second'}]));
    } finally {
        controller.abort();
        if (show) Object.defineProperty(prototype, 'showModal', show); else Reflect.deleteProperty(prototype, 'showModal');
        if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close');
    }
});
