import { mergeExecutionMode } from '../session/execution-mode-policy';
import { DEFAULT_SESSION_SETTINGS, type ChatSessionSettings } from '../contracts';
import type { ConversationManifest } from './types';

/** Retain legacy preferences while retiring the session-wide lock. */
export function sessionSettings(raw: string | null | undefined, manifest: ConversationManifest): ChatSessionSettings {
    const saved = JSON.parse(raw ?? '{}') as Partial<ChatSessionSettings>;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid Session settings');
    const legacyChat = saved.executionModeLocked === true || (saved.executionModeLocked === undefined && !!manifest.rootRoundId && !manifest.flow);
    return {...DEFAULT_SESSION_SETTINGS, ...saved, executionMode: saved.executionMode ?? (legacyChat ? 'chat' : undefined),
        executionModeLocked: false};
}

/** Merge within the settings transaction. */
export function mergeSessionSettings(current: ChatSessionSettings, patch: Partial<ChatSessionSettings>): ChatSessionSettings {
    if (current.harnessConnectionId && Object.hasOwn(patch, 'harnessConnectionId') && patch.harnessConnectionId !== current.harnessConnectionId)
        throw Object.assign(new Error('Harness execution target is fixed for this Session'), {code: 'HARNESS_CONNECTION_CHANGED'});
    return { ...current, ...patch, ...mergeExecutionMode(current, patch),
        version: '1.0', updatedAt: new Date().toISOString() };
}
