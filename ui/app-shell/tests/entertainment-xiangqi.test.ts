// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {game} from '@nestos/cchess';
import type {GameJson, GameLlmRequest, GameLlmResult, GameView} from '@nestos/entertainment-ui';

const ok = (analysis: string): GameLlmResult => ({ok: true, value: {version: 1, analysis, suggestions: [], keyPoints: ['检查对手的直接威胁']}});
const views: GameView[] = [];
afterEach(() => {
    for (const view of views.splice(0)) view.dispose();
    document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function openGame(initial?: GameJson) {
    const root = document.createElement('div'); document.body.append(root);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const generateJson = vi.fn<(request: GameLlmRequest, signal: AbortSignal) => Promise<GameLlmResult>>();
    const write = vi.fn<(state: GameJson) => Promise<void>>().mockResolvedValue(undefined);
    let operation = 0;
    const view = game.mount({root, locale: 'zh-CN', signal: new AbortController().signal, storage: {initial, write},
        llm: {available: true, port: {createOperationId: () => `id-${++operation}`, generateJson}}});
    views.push(view);
    return {root, view, generateJson, write};
}
function button(root: ParentNode, label: string): HTMLButtonElement {
    return [...root.querySelectorAll('button')].find(control => control.textContent === label || control.getAttribute('aria-label') === label)!;
}
function play(root: ParentNode, from: string, to: string): void {
    root.querySelector<HTMLButtonElement>(`[data-square="${from}"]`)!.click();
    root.querySelector<HTMLButtonElement>(`[data-square="${to}"]`)!.click();
}
function send(root: ParentNode, value?: string): void {
    const form = root.querySelector<HTMLFormElement>('.chess-coach__composer form')!;
    if (value !== undefined) form.querySelector('input')!.value = value;
    form.dispatchEvent(new Event('submit', {cancelable: true, bubbles: true}));
}
function chooseMove(root: ParentNode, index: number): HTMLElement {
    root.querySelectorAll<HTMLButtonElement>('.chess-history__move')[index]!.click();
    return root.querySelector<HTMLElement>('.chess-coach--inline')!;
}

it('keeps the last reply below the board and shares voice follow-ups with the saved discussion for that move', async () => {
    const {root, generateJson, write, view} = openGame();
    let voice: EventTarget;
    vi.stubGlobal('SpeechRecognition', class extends EventTarget {
        constructor() {super(); voice = this;}
        start() {}
        abort() {}
    });
    const speak = vi.fn(), cancel = vi.fn();
    vi.stubGlobal('speechSynthesis', {speak, cancel});
    vi.stubGlobal('SpeechSynthesisUtterance', class {constructor(readonly text: string) {}});
    const live = root.querySelector<HTMLElement>('.chess-game__live-coach')!;
    const difficulty = root.querySelector<HTMLSelectElement>('.chess-game__level')!;
    difficulty.value = '0'; difficulty.dispatchEvent(new Event('change'));
    generateJson.mockResolvedValueOnce(ok('第一步点评')).mockResolvedValueOnce(ok('追问的回答'));
    button(root, '自动讲解').click();
    play(root, 'h2', 'e2');
    await vi.waitFor(() => expect(live.textContent).toContain('第一步点评'));
    button(root, '自动讲解').click();
    play(root, 'h9', 'g7');
    expect(live.textContent).toContain('第一步点评');
    button(live, '朗读').click();
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({text: expect.stringContaining('第一步点评'), lang: 'zh-CN'}));
    button(live, '停止朗读').click();
    expect(cancel).toHaveBeenCalledOnce();
    button(live, '语音输入').click();
    voice!.dispatchEvent(Object.assign(new Event('result'), {results: [{isFinal: true, 0: {transcript: '为什么先占中路'}}]}));
    expect(live.querySelector<HTMLInputElement>('form input')!.value).toBe('为什么先占中路');
    send(live);
    await vi.waitFor(() => expect(live.textContent).toContain('追问的回答'));
    const [automatic, followup] = generateJson.mock.calls.map(([request]) => request);
    expect(followup.context).toMatchObject({positionId: (automatic.context as {positionId: number}).positionId, currentMove: {iccs: 'h2e2'}});
    expect(followup.history).toEqual([expect.objectContaining({role: 'user'}), expect.objectContaining({role: 'assistant', text: expect.stringContaining('第一步点评')})]);
    expect(JSON.parse(followup.document!.text).moves.map((row: [number, number, string]) => row[2])).toEqual(['h2e2','h9g7']);
    const saved = write.mock.lastCall![0];
    view.dispose();
    const restored = openGame(saved);
    expect(restored.root.querySelector('.chess-game__live-text')!.textContent).toBe('追问的回答');
    const second = chooseMove(restored.root, 1);
    expect(second.textContent).toContain('这一步还没有讨论');
    const first = chooseMove(restored.root, 0);
    expect(first.textContent).toContain('第一步点评');
    expect(first.textContent).toContain('为什么先占中路');
    expect(first.textContent).toContain('追问的回答');
    expect(restored.generateJson).not.toHaveBeenCalled();
});

it('keeps a pending step reply attached to that step and only sends that step history when following up', async () => {
    const initial = {
        current: {format: 'nestos-xiangqi', version: 1, level: 0, match: {
            fen:'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1',
            root: 0, cursor: 2, tip: 2, reviewing: false,
            moves: [{id: 1,parent: 0,iccs: 'h2e2'}, {id: 2,parent: 1,iccs: 'h9g7'}, {id: 3,parent: 1,iccs: 'b9c7'}],
        }, explanations: [{positionId: 1, answer: {version: 1, analysis: '旧存档第一步', suggestions: []}}],
        reviews: [{positionId: 2, question: '第二步旧提问', answer: {version: 1, analysis: '第二步旧回答', suggestions: []}}]},
    };
    const {root, generateJson} = openGame(initial);
    const first = chooseMove(root, 0);
    expect(first.textContent).toContain('旧存档第一步');
    let settle!: (result: GameLlmResult) => void;
    generateJson.mockImplementationOnce(() => new Promise(resolve => {settle = resolve;}));
    send(first, '续问第一步');
    await vi.waitFor(() => expect(generateJson).toHaveBeenCalledOnce());
    root.querySelector<HTMLButtonElement>('.chess-history__move[data-chess-ply="2"]')!.click();
    expect(root.querySelector('.chess-coach--inline')!.textContent).toContain('第二步旧回答');
    expect(root.querySelector('.chess-game__live-text')!.textContent).toBe('第二步旧回答');
    const request = generateJson.mock.calls[0][0];
    expect(JSON.stringify(request.history)).toContain('旧存档第一步');
    expect(JSON.stringify(request.history)).not.toContain('第二步旧回答');
    expect(JSON.parse(request.document!.text).moves).toContainEqual([3, 1, 'b9c7']);
    settle(ok('迟到的第一步回答'));
    await vi.waitFor(() => expect(root.querySelector('.chess-game__live-text')!.textContent).toBe('迟到的第一步回答'));
    expect(root.querySelector('.chess-coach--inline')!.textContent).not.toContain('迟到的第一步回答');
    button(root.querySelector('.chess-game__live-coach')!, '详情').click();
    expect(root.querySelector('.chess-coach--inline')!.textContent).toContain('迟到的第一步回答');
});

it('sends shortcuts to the displayed discussion and opens a generated line from its chess position', async () => {
    const {root, generateJson} = openGame();
    const difficulty = root.querySelector<HTMLSelectElement>('.chess-game__level')!;
    difficulty.value = '0'; difficulty.dispatchEvent(new Event('change'));
    const live = root.querySelector<HTMLElement>('.chess-game__live-coach')!;
    play(root, 'h2', 'e2');
    generateJson.mockResolvedValueOnce(ok('中路需要留意'));
    button(live, '我如何应对？').click();
    expect(button(live, '生成推演').disabled).toBe(true);
    await vi.waitFor(() => expect(live.textContent).toContain('中路需要留意'));
    play(root, 'h9', 'g7');
    generateJson.mockResolvedValueOnce(ok('先观察中路哪枚棋子缺少保护'));
    button(live, '给我一点提示').click();
    await vi.waitFor(() => expect(live.textContent).toContain('缺少保护'));
    const hint = generateJson.mock.calls[1][0];
    expect(hint.context).toMatchObject({currentMove: {iccs: 'h2e2'}});
    expect(hint.history?.[0].text).toBe('我如何应对？');
    expect(hint.instructions).toContain('Do not give the answer');
    expect(hint.responseSchema.properties).toMatchObject({suggestions: {maxItems: 0}});

    const inline = chooseMove(root, 1);
    const suggestion = {title: '先出马', explanation: '出动右马', steps: [
        {move:'h0g2', intent:'提高右马的活动范围'}, {move:'b9c7', intent:'补充中路防守'},
    ]};
    generateJson.mockResolvedValueOnce({ok:true, value:{version:1, analysis:'可以用这条变例观察双方的发展', suggestions:[suggestion]}});
    button(inline, '生成推演').click();
    await vi.waitFor(() => expect(inline.textContent).toContain('可以用这条变例'));
    const variation = generateJson.mock.calls[2][0];
    expect(variation.context).toMatchObject({currentMove: {iccs: 'h9g7'}});
    expect(variation.history).toEqual([]);
    expect(variation.responseSchema.properties).toMatchObject({
        suggestions: {maxItems: 1, items: {properties: {steps: {maxItems: 4}}}},
    });
    const board = root.querySelector<HTMLElement>('.chess-board')!;
    board.scrollIntoView = vi.fn();
    button(inline, '模拟推演 · 先出马').click();
    expect(board.dataset.preview).toBe('true');
    expect(root.querySelectorAll('.chess-history__move')).toHaveLength(2);
});

it('answers a trial move on its preview board and discards a late reply after leaving the preview', async () => {
    type Request = {revision: number; side: number; play: boolean};
    const searches: {worker: TrialWorker; input: Request}[] = [];
    class TrialWorker {
        onmessage?: (event: {data: {revision: number; candidates: {score: number; line: string[]}[]}}) => void;
        terminate = vi.fn();
        postMessage(input: Request) {searches.push({worker: this, input});}
        reply(input: Request, move: string) {this.onmessage?.({data: {revision: input.revision, candidates: [{score: 50, line: [move]}]}});}
    }
    vi.stubGlobal('Worker', TrialWorker);
    const {root, generateJson} = openGame();
    const difficulty = root.querySelector<HTMLSelectElement>('.chess-game__level')!;
    difficulty.value = '0'; difficulty.dispatchEvent(new Event('change'));
    play(root, 'h2', 'e2');
    generateJson.mockResolvedValueOnce({ok: true, value: {version: 1, analysis: '可先跳马', suggestions: [
        {title: '应手', explanation: '先发展', steps: [{move: 'h9g7', intent: '巩固中路'}]},
    ]}});
    const live = root.querySelector<HTMLElement>('.chess-game__live-coach')!;
    button(live, '生成推演').click();
    await vi.waitFor(() => expect(button(live, '推演').hidden).toBe(false));
    const count = searches.length;
    button(live, '推演').click();
    expect(searches).toHaveLength(count);

    play(root, 'h0', 'g2');
    const first = searches.at(-1)!;
    expect(first.input).toMatchObject({side: -1, play: true});
    first.worker.reply(first.input, 'a0a1');
    expect(root.textContent).toContain('引擎未能应手');
    button(root, '重试').click();
    const retry = searches.at(-1)!;
    expect(retry.worker).not.toBe(first.worker);
    retry.worker.reply(retry.input, 'b9c7');
    expect(root.querySelector('[data-square="c7"]')?.getAttribute('data-last')).toBe('true');
    expect(root.querySelectorAll('.chess-history__move')).toHaveLength(1);

    play(root, 'b0', 'c2');
    const late = searches.at(-1)!;
    button(root, '退出').click();
    expect(late.worker.terminate).toHaveBeenCalledOnce();
    late.worker.reply(late.input, 'a9a8');
    expect(root.querySelector('.chess-board')?.getAttribute('data-preview')).toBe('false');
    expect(root.querySelectorAll('.chess-history__move')).toHaveLength(1);
});
