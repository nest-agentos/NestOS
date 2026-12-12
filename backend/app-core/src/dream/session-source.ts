import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {DreamSource, SourceAuthority, SourcePort} from '@nestos/dream';
import {TWIN_MANAGED_SOURCE_MAX_BYTES, type NestosTwinSourceReader} from '@nestos/digital-twin';
import {isDreamSessionName} from './session-name';

export interface DreamSessionSource {id: string; projectId: string; connectionId: string; sessionId: string; title?: string; profileId?: string; maxRounds: number; since?: number}
const log = createModuleLogger('dream-session-source');

/** The host verifies project membership and grant on each authorization. */
export function sessionSourcePort(selected: DreamSessionSource, reader: Pick<NestosTwinSourceReader, 'readSessionWindow' | 'readHarnessWindow'> & Partial<Pick<NestosTwinSourceReader, 'readHarnessProfileWindow' | 'readLocalProjectSessionsWindow'>>,
    authorize: (source: DreamSessionSource) => Promise<SourceAuthority>): SourcePort<string> {
    const frozen = structuredClone(selected);
    const check = (source: DreamSource) => {
        if (source.id !== frozen.id || source.projectId !== frozen.projectId || source.connectionId !== frozen.connectionId)
            throw new Error('DREAM_SOURCE_BINDING_CHANGED');
    };
    return {authorize: async source => {check(source); return authorize(frozen);}, read: async (source, limit) => {
        const started = Date.now();
        try {
            check(source); if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('DREAM_SOURCE_LIMIT');
            const result = frozen.sessionId === '*'
                ? (frozen.profileId
                    ? await reader.readHarnessProfileWindow!(frozen.projectId, frozen.profileId, frozen.maxRounds, frozen.since, source.cursor, isDreamSessionName)
                    : await reader.readLocalProjectSessionsWindow!(frozen.projectId, frozen.maxRounds, frozen.since, source.cursor, id => id.startsWith('dream-schedule-')))
                : (frozen.profileId
                    ? await reader.readHarnessWindow(frozen.projectId, frozen.profileId, frozen.sessionId, frozen.maxRounds, source.cursor)
                    : await reader.readSessionWindow(frozen.sessionId, frozen.maxRounds));
            const version = JSON.stringify([result.nativeIdentity, result.hash]), cursor = 'cursor' in result && typeof result.cursor === 'string' ? result.cursor : sha256HexSync(version);
            log.info('dream.session.source', {operationId: frozen.id, stage: 'window', result: 'success', maxRounds: frozen.maxRounds,
                outputBytes: new TextEncoder().encode(result.text).length,
                hasOlder: result.hasOlder, ...('historyBytes' in result && 'contextBytes' in result
                    ? {returnedVisibleTurns: result.scannedRounds, historyBytes: result.historyBytes, contextBytes: result.contextBytes}
                    : {scannedRounds: result.scannedRounds}), durationMs: Date.now() - started});
            return {items: cursor === source.cursor || !result.text ? [] : [result.text], cursor, version, scanned: 1};
        } catch (error) {
            const code = error instanceof Error && /^(DREAM|TWIN)_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_SOURCE_READ_FAILED';
            log.warn('dream.session.source', {operationId: frozen.id, stage: 'window', result: 'failure', code,
                ...(code === 'TWIN_SOURCE_LIMIT' ? {configuredOutputMaxBytes: frozen.profileId ? TWIN_MANAGED_SOURCE_MAX_BYTES : 32768} : {}),
                durationMs: Date.now() - started});
            throw new Error(code);
        }
    }};
}
