// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {mountSessionMonitor} from '../src/projects/session-monitor';
import type {SessionMonitorInterest} from '@nestos/app-contracts/services';

it('updates selected cards, loads history, opens the focused session, and releases observation', async () => {
    const tabs = document.createElement('div');
    tabs.className = 'workbench-tabs__panel';
    const list = document.createElement('div');
    tabs.append(list);
    document.body.append(tabs);
    const sessions = ['first', 'second'].map(sessionId => ({sessionId, path: '/' + sessionId, title: sessionId}));
    let changed!: (sessionId?: string) => void;
    const stop = vi.fn(), open = vi.fn(async () => {});
    const read = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId, before}) => ({
        sessionId, page: {title: sessionId, phase: 'running' as const, branch: 'main', before: before ? undefined : 'older',
            output: [{id: before ?? 'latest', text: before ? 'Earlier output' : `Output for ${sessionId}`}]},
    })));
    const dispose = mountSessionMonitor(list, sessions, read, open, () => !tabs.hidden, listener => {changed = listener; return stop;});
    try {
        await vi.waitFor(() => expect(tabs.textContent).toContain('Output for second'));
        expect(read).toHaveBeenCalledTimes(1);
        expect(document.querySelectorAll('.llm-output-view')).toHaveLength(2);
        expect(tabs.querySelector('textarea')).toBeNull();
        const [first] = tabs.querySelectorAll('.session-monitor__card');
        first.querySelector<HTMLButtonElement>(':scope > button')!.click();
        await vi.waitFor(() => expect(first.textContent).toContain('Earlier output'));
        first.querySelector<HTMLButtonElement>('header button')!.click();
        expect(open).toHaveBeenCalledWith('/first');
        changed('second');
        await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith([{sessionId: 'second'}]));
        tabs.hidden = true;
        changed('first');
        tabs.hidden = false;
        await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith([{sessionId: 'first'}, {sessionId: 'second'}]));
        expect(first.textContent).toContain('Earlier output');
    } finally {dispose(); tabs.remove();}
    expect(stop).toHaveBeenCalledOnce();
    expect(list.hidden).toBe(false);
});

it('renders 24 cards and reads visible cards in batches of six', async () => {
    const list = document.createElement('div');
    document.body.append(list);
    const sessions = Array.from({length: 24}, (_, index) => ({sessionId: String(index), path: '/' + index, title: String(index)}));
    let intersect!: IntersectionObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: IntersectionObserverCallback) {intersect = callback;}
        observe() {}
        disconnect = disconnect;
    });
    const read = vi.fn(async (_interests: SessionMonitorInterest[]) => []);
    const dispose = mountSessionMonitor(list, sessions, read, async () => {}, () => true, () => () => {});
    try {
        const cards = Array.from(document.querySelectorAll('.session-monitor__card'));
        expect(cards).toHaveLength(24);
        expect(read).not.toHaveBeenCalled();
        const move = (elements: Element[], isIntersecting: boolean) => intersect(
            elements.map(target => ({target, isIntersecting}) as IntersectionObserverEntry), {} as IntersectionObserver);
        move(cards.slice(0, 8), true);
        await vi.waitFor(() => expect(read.mock.calls.map(([interests]) => interests.length)).toEqual([6, 2]));
        move(cards.slice(0, 8), false);
        move(cards.slice(-1), true);
        await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith([{sessionId: '23'}]));
    } finally {dispose(); list.remove(); vi.unstubAllGlobals();}
    expect(disconnect).toHaveBeenCalledOnce();
});
