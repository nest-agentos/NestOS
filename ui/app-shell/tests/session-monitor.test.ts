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

it('filters by phase group, sorts attention cards first, retries failed cards, and dismisses cards', async () => {
    const list = document.createElement('div');
    document.body.append(list);
    const sessions = [
        {sessionId: 'done', path: '/done', title: 'Done Session', projectName: 'Alpha'},
        {sessionId: 'blocked', path: '/blocked', title: 'Blocked Session', projectName: 'Beta'},
        {sessionId: 'broken', path: '/broken', title: 'Broken Session', projectName: 'Alpha'},
    ];
    let failBroken = true;
    const open = vi.fn(async () => {});
    const read = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId}) => {
        if (sessionId === 'broken' && failBroken) return {sessionId, code: 'EIO'};
        const phase = sessionId === 'blocked' ? 'waiting-approval' as const : 'completed' as const;
        return {sessionId, page: {title: sessionId, phase, branch: 'main', output: [{id: '1', text: `Out ${sessionId}`}]}};
    }));
    const dispose = mountSessionMonitor(list, sessions, read, open, () => true, () => () => {});
    try {
        await vi.waitFor(() => expect(document.querySelector('[data-filter="attention"]')?.textContent).toContain('1'));
        const cards = () => Array.from(document.querySelectorAll<HTMLElement>('.session-monitor__card'));
        const blockedCard = cards().find(card => card.dataset.phase === 'waiting-approval')!;
        expect(blockedCard.dataset.attention).toBe('true');

        const handleBtn = blockedCard.querySelector<HTMLButtonElement>('.session-monitor__action')!;
        expect(handleBtn.hidden).toBe(false);
        handleBtn.click();
        expect(open).toHaveBeenCalledWith('/blocked');

        document.querySelector<HTMLButtonElement>('[data-action="sort-attention"]')!.click();
        expect(Number(blockedCard.style.order)).toBeLessThan(Number(cards().find(card => card.dataset.phase === 'completed')!.style.order));

        document.querySelector<HTMLButtonElement>('[data-filter="attention"]')!.click();
        expect(cards().filter(card => !card.hidden)).toHaveLength(1);
        document.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();
        expect(cards().filter(card => !card.hidden)).toHaveLength(3);

        const brokenCard = cards().find(card => card.dataset.phase === 'error')!;
        failBroken = false;
        brokenCard.querySelector<HTMLButtonElement>('.session-monitor__retry')!.click();
        await vi.waitFor(() => expect(brokenCard.dataset.phase).toBe('completed'));

        cards()[0].querySelector<HTMLButtonElement>('.session-monitor__dismiss')!.click();
        expect(cards()).toHaveLength(2);
    } finally {dispose(); list.remove();}
});

it('shows the embedded LLMChatInput dock when a card is selected, preserves per-session drafts, and submits with stable operationId', async () => {
    const list = document.createElement('div');
    document.body.append(list);
    const sessions = [
        {sessionId: 'alpha', path: '/alpha', title: 'Alpha Chat', projectName: 'Core'},
        {sessionId: 'beta', path: '/beta', title: 'Beta Chat', projectName: 'Core'},
    ];
    let failNext = true;
    const send = vi.fn(async (_target, _text: string, _operationId: string) => {
        if (failNext) throw new Error('Transient error');
    });
    const read = vi.fn(async (interests: SessionMonitorInterest[]) => interests.map(({sessionId}) => ({
        sessionId, page: {title: sessionId === 'alpha' ? 'Alpha Chat' : 'Beta Chat', phase: 'idle' as const, branch: 'main', output: []},
    })));
    const dispose = mountSessionMonitor(list, sessions, read, async () => {}, () => true, () => () => {}, {send});
    try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        expect(document.querySelector('textarea')).toBeNull();
        const [alphaCard, betaCard] = Array.from(document.querySelectorAll<HTMLElement>('.session-monitor__card'));

        alphaCard.querySelector<HTMLElement>('.session-monitor__body')!.click();
        expect(alphaCard.dataset.selected).toBe('true');
        const textarea = document.querySelector<HTMLTextAreaElement>('.session-monitor__composer textarea.llm-chat__input')!;
        expect(textarea).not.toBeNull();
        expect(document.querySelector('.session-monitor__composer-name')?.textContent).toContain('Alpha Chat');

        textarea.value = 'Check build logs';
        textarea.dispatchEvent(new Event('input', {bubbles: true}));

        betaCard.querySelector<HTMLElement>('.session-monitor__body')!.click();
        expect(betaCard.dataset.selected).toBe('true');
        expect(alphaCard.dataset.selected).toBe('false');
        expect(textarea.value).toBe('');

        alphaCard.querySelector<HTMLElement>('.session-monitor__body')!.click();
        expect(textarea.value).toBe('Check build logs');

        const sendBtn = document.querySelector<HTMLButtonElement>('.session-monitor__composer button[type="submit"]')!;
        sendBtn.click();
        await vi.waitFor(() => expect(document.querySelector('.session-monitor__composer')?.textContent).toContain('Transient error'));
        expect(textarea.value).toBe('Check build logs');

        const firstOpId = send.mock.calls[0][2];
        failNext = false;
        sendBtn.click();
        await vi.waitFor(() => expect(textarea.value).toBe(''));
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1]).toEqual([{sessionId: 'alpha', path: '/alpha', branch: 'main'}, 'Check build logs', firstOpId]);
        await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith([{sessionId: 'alpha'}]));

        document.querySelector<HTMLButtonElement>('.session-monitor__composer-close')!.click();
        expect(document.querySelector<HTMLElement>('.session-monitor__composer')!.hidden).toBe(true);
        expect(alphaCard.dataset.selected).toBe('false');
    } finally {dispose(); list.remove();}
});

it('displays live activity on running cards and polls running cards until they settle', async () => {
    vi.useFakeTimers();
    const list = document.createElement('div');
    document.body.append(list);
    let step = 0;
    const read = vi.fn(async (interests: SessionMonitorInterest[]) => {
        step++;
        return interests.map(({sessionId}) => ({
            sessionId,
            page: step === 1
                ? {title: 'Worker', phase: 'running' as const, activity: 'tool' as const, branch: 'main', output: [{id: '1', text: 'Running tool'}]}
                : {title: 'Worker', phase: 'completed' as const, branch: 'main', output: [{id: '1', text: 'All done'}]},
        }));
    });
    const dispose = mountSessionMonitor(list, [{sessionId: 'w1', path: '/w1', title: 'Worker'}], read, async () => {}, () => true, () => () => {});
    try {
        await vi.advanceTimersByTimeAsync(10);
        const card = document.querySelector<HTMLElement>('.session-monitor__card')!;
        expect(card.dataset.phase).toBe('running');
        expect(card.querySelector('.session-monitor__status-label')?.textContent).toBeTruthy();
        expect(read).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(2_600);
        expect(read).toHaveBeenCalledTimes(2);
        expect(card.dataset.phase).toBe('completed');
        expect(card.textContent).toContain('All done');

        // Once settled, the 2.5s fast live timer stops firing
        await vi.advanceTimersByTimeAsync(5_000);
        expect(read).toHaveBeenCalledTimes(2);
    } finally {
        dispose();
        list.remove();
        vi.useRealTimers();
    }
});

it('keeps board updates independent from waits and only clears the viewed branch revision', async () => {
    const {BlackboardVisits} = await import('../src/projects/blackboard-visits');
    const visits = new BlackboardVisits({});
    const root = document.createElement('div'), list = document.createElement('div');
    root.append(list); document.body.append(root);
    const open = vi.fn(async () => {});
    const show = vi.fn(() => true);
    const binding = visits.bind('one','main',show);
    const dispose = mountSessionMonitor(list,[{path:'/one',sessionId:'one',title:'Worker'}],async () => [{
        sessionId:'one',page:{title:'Worker',output:[],phase:'waiting-approval',branch:'main',
            wait:{reason:'approval',since:Date.now()-180000},blackboard:{revision:4,count:2,updatedAt:1234}},
    }],open,()=>true,()=>()=>{},{visits});
    try {
        const badge = () => root.querySelector<HTMLButtonElement>('.session-monitor__board')!;
        await vi.waitFor(()=>expect(badge()?.dataset.unread).toBe('true'));
        expect(badge().textContent).toContain('2');
        expect(root.querySelector('.session-monitor__wait')?.textContent).toContain('3');
        badge().click();
        await vi.waitFor(()=>expect(show).toHaveBeenCalledWith(4));
        expect(open).toHaveBeenCalledWith('/one');
        await visits.viewed('one','other',4);
        expect(await visits.unread('one','main',4)).toBe(true);
        await visits.viewed('one','main',4);
        await vi.waitFor(()=>expect(badge().dataset.unread).toBe('false'));
        expect(await visits.unread('one','main',5)).toBe(true);
    } finally {binding.close(); dispose(); root.remove();}
});
