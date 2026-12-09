// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {ChatView} from '@nestos/llm-ui';
import type {ChatInputSettings} from '../domain/ports/IChatInputPresenter';
import {chatSelectors, mountChatSettings, readThinkingPreset, thinkingSelection} from './chat-settings';
import {resolveChatImageResize} from '../components/input/image-processing-session';

function fixture(supported = true, initial: ChatInputSettings = {executionMode: 'chat'}) {
    const root = document.createElement('div'), configureInput = vi.fn(), settings: ChatInputSettings = {...initial};
    const flushDraft = vi.fn(async () => {});
    const view = {getDraft: () => ({revision: 3, selection: {connectionId: 'saved'}}), configureInput, flushDraft} as unknown as ChatView;
    const menu = mountChatSettings(root, () => view, () => settings, vi.fn(), () => supported);
    const details = root.querySelector<HTMLDetailsElement>('[data-chat-settings]')!;
    details.open = true; details.dispatchEvent(new Event('toggle'));
    const toggle = root.querySelector<HTMLInputElement>('[name=allowTools]');
    return {settings, configureInput, flushDraft, toggle, root, details, menu};
}

it('places high-frequency preferences directly in the menu and saves immediately', () => {
    expect(chatSelectors([], {}).some(item => item.id === 'executionMode')).toBe(false);
    const f = fixture();
    const webSearch = f.root.querySelector<HTMLInputElement>('[name=webSearchEnabled]')!;
    const history5 = f.root.querySelector<HTMLButtonElement>('[data-history="5"]')!;
    const thinking = f.root.querySelector<HTMLSelectElement>('[name=thinking]')!;
    expect(f.toggle!.closest('details')).toBeNull();
    expect(webSearch.closest('details')).toBeNull();
    expect(history5.closest('details')).toBeNull();
    expect(thinking.closest('details')).toBeNull();
    expect(f.details.querySelector('button[type=submit]')).toBeNull();

    f.toggle!.checked = true; f.toggle!.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({connectionId: 'saved', executionMode: 'agent'})}, 3);

    webSearch.checked = false; webSearch.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({webSearchEnabled: 'false'})}, 3);

    history5.click();
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({historyLength: '5'})}, 3);

    thinking.value = 'high'; thinking.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({thinkingEnabled: 'true', reasoningEffort: 'high'})}, 3);

    thinking.value = 'off'; thinking.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({thinkingEnabled: 'false', reasoningEffort: ''})}, 3);
    expect(f.flushDraft).toHaveBeenCalledTimes(5);

    f.menu.destroy();
    expect(f.root.children).toHaveLength(0);
});

it('saves low-frequency chat settings immediately and validates temperature', () => {
    const f = fixture();
    const temp = f.details.querySelector<HTMLInputElement>('[name=temperature]')!;
    const block = f.details.querySelector<HTMLInputElement>('[name=blockMode]')!;
    const instructions = f.details.querySelector<HTMLTextAreaElement>('[name=systemPromptAppend]')!;

    temp.value = '3.5'; temp.dispatchEvent(new Event('change'));
    expect(f.configureInput).not.toHaveBeenCalled();
    expect(f.details.querySelector('[role=alert]')!.textContent).toContain('0 – 2');

    temp.value = '0.7'; temp.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({temperature: '0.7'})}, 3);
    expect(f.details.querySelector('[role=alert]')!.textContent).toBe('');

    block.checked = true; block.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({streamMode: 'false'})}, 3);

    instructions.value = '  Be concise  '; instructions.dispatchEvent(new Event('change'));
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({systemPromptAppend: 'Be concise'})}, 3);
});

it('maps unified thinking presets bidirectionally with thinkingEnabled and reasoningEffort', () => {
    expect(readThinkingPreset({})).toBe('');
    expect(readThinkingPreset({thinkingEnabled: false, reasoningEffort: 'high'})).toBe('off');
    expect(readThinkingPreset({thinkingEnabled: true})).toBe('auto');
    expect(readThinkingPreset({thinkingEnabled: true, reasoningEffort: 'medium'})).toBe('medium');
    expect(thinkingSelection('')).toEqual({thinkingEnabled: '', reasoningEffort: ''});
    expect(thinkingSelection('off')).toEqual({thinkingEnabled: 'false', reasoningEffort: ''});
    expect(thinkingSelection('xhigh')).toEqual({thinkingEnabled: 'true', reasoningEffort: 'xhigh'});
});

it('refreshes the switch when the selected mode changes and rechecks the lock before saving', () => {
    const f = fixture();
    f.settings.executionMode = 'agent'; f.menu.update();
    expect(f.toggle!.checked).toBe(true);
    f.settings.executionModeLocked = true;
    f.toggle!.checked = false; f.toggle!.dispatchEvent(new Event('change'));
    expect(f.toggle!.checked).toBe(true);
    expect(f.toggle!.disabled).toBe(true);
    expect(f.configureInput).not.toHaveBeenCalled();
});

it('hides the local switch for unsupported sessions', () => {
    const f = fixture(false); expect(f.toggle!.closest('[hidden]')).not.toBeNull();
    f.toggle!.dispatchEvent(new Event('change'));
    expect(f.configureInput).not.toHaveBeenCalled();
});

it('uses 1600 by default and preserves explicit image preferences', () => {
    expect(resolveChatImageResize()).toEqual({mode: 'max-edge', maxEdge: 1600});
    expect(resolveChatImageResize(undefined, {mode: 'max-edge', maxEdge: 1024})).toEqual({mode: 'max-edge', maxEdge: 1024});
    expect(resolveChatImageResize({mode: 'original'})).toEqual({mode: 'original'});
});
