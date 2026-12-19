import {resolveChatImageResize} from '../components/input/chat-image-resize';
import type {ChatInputSettings} from '../domain/ports/IChatInputPresenter';

const booleans = ['streamMode', 'thinkingEnabled', 'webSearchEnabled'] as const;
const numbers = ['temperature', 'historyLength'] as const;
const strings = ['connectionId', 'modelTier', 'executionMode', 'reasoningEffort', 'systemPromptAppend'] as const;

export function chatSettings(selection: Readonly<Record<string, string>> | undefined, base: ChatInputSettings = {}): ChatInputSettings {
    const result = {...base};
    for (const key of booleans) if (selection && Object.hasOwn(selection, key)) result[key] = selection[key] === 'true' ? true : selection[key] === 'false' ? false : undefined;
    for (const key of numbers) if (selection && Object.hasOwn(selection, key)) {
        const value = selection[key]; if (value && !Number.isFinite(Number(value))) throw new Error('Invalid numeric chat preference');
        result[key] = value === '' ? undefined : Number(value);
    }
    for (const key of strings) if (selection && Object.hasOwn(selection, key)) Object.assign(result, {[key]: selection[key] || undefined});
    if (selection?.imageResize) result.imageResize = resolveChatImageResize(JSON.parse(selection.imageResize), {mode: 'max-edge', maxEdge: 1024});
    if (base.executionModeLocked) result.executionMode = base.executionMode;
    return result;
}

export function executionSettings(selection: Readonly<Record<string, string>> | undefined, base: ChatInputSettings) {
    const settings = chatSettings(selection, base);
    return {...settings, modelTier: settings.modelTier === 'auto' ? undefined : settings.modelTier,
        ...(settings.reasoningEffort === 'auto' ? {reasoningEffort: undefined} : {})};
}
