// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {ChatInput} from '../../llm-ui-adapter/src/components/input/ChatInputView';

class Recognition extends EventTarget {
    static current: Recognition;
    readonly start = vi.fn();
    readonly stop = vi.fn();
    readonly abort = vi.fn();

    constructor() {super(); Recognition.current = this;}
    final(transcript: string): void {
        this.dispatchEvent(Object.assign(new Event('result'), {
            resultIndex: 0, results: [{0: {transcript}, isFinal: true}],
        }));
    }
}

let input: ChatInput | undefined;
afterEach(() => {input?.destroy(); input = undefined; document.body.replaceChildren(); vi.unstubAllGlobals();});

it('persists dictation through the compatibility draft path and retires it on scope change and adoption', () => {
    vi.stubGlobal('SpeechRecognition', Recognition);
    const root = document.createElement('div'); document.body.append(root);
    const options = {onSend: vi.fn(), onStop: vi.fn(), onDraftChange: vi.fn()};
    input = new ChatInput(root, options);
    input.setDraftScope('main');
    input.setConfig({text: 'Existing'});
    const mic = root.querySelector<HTMLButtonElement>('[data-chat-action=dictation]')!;
    expect(mic.querySelector('svg')).not.toBeNull();
    mic.click(); const first = Recognition.current;
    mic.click(); expect(first.stop).toHaveBeenCalledOnce();
    first.final('dictated');
    expect(input.getConfig().text).toBe('Existing dictated');
    expect(options.onDraftChange).toHaveBeenCalled();
    expect(options.onSend).not.toHaveBeenCalled();

    input.setDraftScope('another');
    input.setConfig({text: 'Another draft'});
    expect(first.abort).toHaveBeenCalledOnce();
    first.final('late text');
    expect(input.getConfig().text).toBe('Another draft');
    mic.click(); const second = Recognition.current;
    input.adopt(options);
    expect(second.abort).toHaveBeenCalledOnce();
    second.final('late after rebind');
    expect(input.getConfig().text).toBe('Another draft');
});
