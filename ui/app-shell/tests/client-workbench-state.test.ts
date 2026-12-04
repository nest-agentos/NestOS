// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {ClientWorkbenchState} from '../src/persistence/client-workbench-state';

afterEach(() => { sessionStorage.clear(); vi.useRealTimers(); });

const snapshot = {version: 1 as const, tabs: [{id: 'note', title: 'Note', pinned: false}]};

it('restores only within the same tab, account and workspace', () => {
    new ClientWorkbenchState('alice').port('files').save(snapshot);
    expect(new ClientWorkbenchState('alice').port('files').load()?.tabs).toMatchObject(snapshot.tabs);
    expect(new ClientWorkbenchState('bob').port('files').load()).toBeUndefined();
    expect(new ClientWorkbenchState('alice').port('chat').load()).toBeUndefined();
    sessionStorage.clear();
    expect(new ClientWorkbenchState('alice').port('files').load()).toBeUndefined();
});

it('renews accessed snapshots and removes expired snapshots without touching drafts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01'));
    const state = new ClientWorkbenchState('alice');
    state.port('files').save(snapshot);
    state.port('chat').save(snapshot);
    sessionStorage.setItem('draft', 'saved');
    vi.setSystemTime(new Date('2026-12-03'));
    expect(new ClientWorkbenchState('alice').port('files').load()?.tabs).toMatchObject(snapshot.tabs);
    vi.setSystemTime(new Date('2026-12-04'));
    const restored = new ClientWorkbenchState('alice');
    expect(restored.port('chat').load()).toBeUndefined();
    expect(restored.port('files').load()?.tabs).toMatchObject(snapshot.tabs);
    expect(sessionStorage.length).toBe(2);
    expect(sessionStorage.getItem('draft')).toBe('saved');
});

it('persists only the final snapshot after nested opening scopes finish', () => {
    const state = new ClientWorkbenchState('alice'), port = state.port('files');
    const outer = port.begin!(), inner = port.begin!();
    port.save({version: 1, tabs: []});
    inner();
    inner();
    expect(state.port('files').load()).toBeUndefined();
    port.save(snapshot);
    outer();
    outer();
    expect(state.port('files').load()?.tabs).toMatchObject(snapshot.tabs);
});
