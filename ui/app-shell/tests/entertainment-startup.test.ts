// @vitest-environment jsdom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {GameMountContext} from '@nestos/entertainment-ui';
import type {StartupReadResult} from '@nestos/app-contracts/services';
import {entertainmentGames} from '../src/entertainment/games';
import {setFileRecoveryOwner} from '../src/persistence/file-recovery-store';
import {initialReadRequest} from '../src/lifecycle/startup-read';
import {parseWorkspaceHash} from '../src/navigation/workspace-hash';

const mounted = vi.hoisted(() => vi.fn((_context: GameMountContext) => ({dispose() {}, setVisible() {}})));
vi.mock('@nestos/cchess', () => ({createXiangqiGame: () => ({mount: mounted})}));
vi.mock('@nestos/llm-ui-adapter/independent', () => ({sessionReferenceCandidates: vi.fn(), sessionReferenceExcerpt: vi.fn()}));
vi.mock('../src/entertainment/game-llm', () => ({gameLlm: vi.fn()}));

const name = 'entertainment-game.xiangqi';
const request = (hash: string) => initialReadRequest(parseWorkspaceHash(hash, 'start'));
const startup = (): StartupReadResult => ({
    request: request('#/entertainment/games/xiangqi'), documents: {value: {[name]: {time: 30, state: 'prepared'}}},
});
const backup = (owner: string, time: number) => localStorage.setItem('nestos.' + name + ':' + owner, JSON.stringify({time, state: owner}));
beforeEach(() => {
    const records = new Map<string, string>();
    vi.stubGlobal('localStorage', {getItem: (key: string) => records.get(key) ?? null,
        setItem: (key: string, value: string) => records.set(key, value)});
});
afterEach(() => {
    vi.unstubAllGlobals();
    setFileRecoveryOwner('');
    mounted.mockClear();
});

function fixture(initial?: StartupReadResult) {
    const readUiDocuments = vi.fn(async () => ({[name]: {time: 50, state: 'fresh'}}));
    const writeUiDocuments = vi.fn(async () => {});
    const take = vi.fn(() => initial);
    const {virtualViews} = entertainmentGames({readUiDocuments, writeUiDocuments} as never, 'entertainment', vi.fn(), undefined, take);
    const open = async () => {
        const game = virtualViews[0]!;
        if (!('mount' in game)) throw new Error('Missing game mount');
        const controller = new AbortController();
        try {
            const view = await game.mount(document.createElement('main'), controller.signal);
            view.dispose();
            return mounted.mock.calls.at(-1)![0].storage!;
        } finally {controller.abort();}
    };
    return {readUiDocuments, writeUiDocuments, take, open};
}

it.each([false, true])('only selects the game opened by the startup route (mobile=%s)', mobile => {
    vi.stubGlobal('matchMedia', () => ({matches: mobile}));
    const documents = (hash: string) => request(hash).documents!.filter(key => key.startsWith('entertainment-game.'));
    expect(documents('#/entertainment')).toEqual(mobile ? [] : [name]);
    expect(documents('#/entertainment/games/xiangqi')).toEqual([name]);
    expect(request('#/entertainment/games/xiangqi').documents).toContain('entertainment-workspace.ui');
    for (const hash of ['#/entertainment/games/unknown', '#/entertainment/%2Ffile.md', '#/entertainment/games/xiangqi/other', '#/notes'])
        expect(documents(hash)).toEqual([]);
});

it('uses the selected save once and reads a new snapshot on remount', async () => {
    const f = fixture(startup());
    expect((await f.open()).initial).toBe('prepared');
    expect(f.readUiDocuments).not.toHaveBeenCalled();
    expect((await f.open()).initial).toBe('fresh');
    expect(f.readUiDocuments.mock.calls).toEqual([[[name]]]);
    expect(f.take).toHaveBeenCalledOnce();
    expect(f.writeUiDocuments).not.toHaveBeenCalled();
});

it('treats an absent key in a successful snapshot as a resolved empty save', async () => {
    const f = fixture({request: request('#/entertainment'), documents: {value: {}}});
    expect((await f.open()).initial).toBeUndefined();
    expect(f.readUiDocuments).not.toHaveBeenCalled();
});

it('rejects stale scope, failed reads and unrequested saves', async () => {
    const initial = startup();
    const f = fixture(initial);
    setFileRecoveryOwner('other');
    expect((await f.open()).initial).toBe('fresh');
    for (const response of [undefined, {...initial, documents: {code: 'EIO'}}, {...initial, request: request('#/notes')}]) {
        const retry = fixture(response);
        expect((await retry.open()).initial).toBe('fresh');
        expect(retry.readUiDocuments).toHaveBeenCalledOnce();
    }
});

it('keeps newer local progress for this owner and treats a failed live read without backup as an error', async () => {
    setFileRecoveryOwner('me');
    backup('me', 40); backup('other', 60);
    expect((await fixture(startup()).open()).initial).toBe('me');
    const offline = fixture();
    offline.readUiDocuments.mockRejectedValue(new Error('offline'));
    expect((await offline.open()).initial).toBe('me');
    setFileRecoveryOwner('unknown');
    await expect(offline.open()).rejects.toMatchObject({code: 'GAME_SAVE_READ_FAILED'});
    expect(offline.writeUiDocuments).not.toHaveBeenCalled();
});
