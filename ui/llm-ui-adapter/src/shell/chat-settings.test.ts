// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {ChatView} from '@nestos/llm-ui';
import type {ChatInputSettings} from '../domain/ports/IChatInputPresenter';
import {chatSelectors, mountChatSettings} from './chat-settings';
import {resolveChatImageResize} from '../components/input/image-processing-session';

function fixture(supported = true) {
    const root = document.createElement('div'), configureInput = vi.fn(), settings: ChatInputSettings = {executionMode: 'chat'};
    const flushDraft = vi.fn(async () => {});
    const view = {getDraft: () => ({revision: 3, selection: {connectionId: 'saved'}}), configureInput, flushDraft} as unknown as ChatView;
    const menu = mountChatSettings(root, () => view, () => settings, vi.fn(), () => supported);
    const details = root.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle'));
    const form = root.querySelector('form')!, toggle = root.querySelector<HTMLInputElement>('[name=allowTools]');
    return {settings, configureInput, flushDraft, toggle, root, form, menu};
}
it('shows the switch directly in the menu and saves without opening settings', () => {
    expect(chatSelectors([], {}).some(item => item.id === 'executionMode')).toBe(false);
    const f = fixture();
    expect(f.toggle!.closest('details')).toBeNull();
    expect(f.form.querySelector('[name=allowTools]')).toBeNull();
    f.toggle!.checked = true; f.toggle!.dispatchEvent(new Event('change'));
    expect(f.flushDraft).toHaveBeenCalledOnce();
    expect(f.configureInput).toHaveBeenCalledWith({selection: expect.objectContaining({connectionId: 'saved', executionMode: 'agent'})}, 3);
    f.menu.destroy();
    expect(f.root.children).toHaveLength(0);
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
