import {createModuleLogger, diagnosticContext, sha256HexSync} from '@nestos/common';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import type {JsonValue, Kernel} from '@nestos/durable-kernel';
import type {MailArchiveRequest, ReadToolExecution} from '@nestos/superadmin';
import {json, materialFiles, materialOperation, materialStorage} from '../session/session-materials';
import {messageItem} from './mail-deletion';
import {readMailDigestInput} from './mail-archive';

const log = createModuleLogger('superadmin.mail.materials');

export async function exportMailMaterials(services: LocalApplicationServices, kernel: Kernel, sourceTool: string,
    authorize: (tool: string) => Promise<void>, actorId: string, query: MailArchiveRequest, signal: AbortSignal, execution: ReadToolExecution) {
    const {sessionId, taskId, effectId} = execution;
    const materialId = materialOperation('materials', taskId, effectId), started = Date.now();
    const diagnostic = {...diagnosticContext(), operation: 'superadmin.mail.materials', operationId: materialId, sessionId};
    try {
        const {manifest, url} = await materialStorage({kernel, repository: services.sessionRepository, sessionId})
            .publish(materialId, sourceTool, sha256HexSync(JSON.stringify(query)), signal, authorize, async () => {
                const {items, evidence, sourceFound, reviewedThreads, ...coverage} = await readMailDigestInput(services.vfs, query, signal);
                if (!sourceFound) throw Object.assign(new Error('Mail source unavailable'), {code: 'MAIL_SOURCE_NOT_FOUND'});
                const {selectionFile, included} = mailEvidence(actorId, evidence.messages);
                return {documents: materialFiles(items, 'mail-headers'), evidence: selectionFile, coverage: json({...coverage, exportedThreads: reviewedThreads,
                    evidenceFields: ['subject', 'sender'], selectionCount: included, selectionComplete: included === evidence.count,
                    ...(coverage.timeWindow ? {timeWindowAppliedBy: 'mail-archive-date-index',
                        timeWindowEvidence: 'The archive verified the date of every included item against this window before exporting its subject and sender.'} : {}),
                    ...(coverage.warnings.includes('MAIL_MESSAGE_DATE_MISSING')
                        ? {missingDateEvidence: 'The archive excluded undated entries. This warning is about those excluded entries only.'} : {}),
                }) as Record<string, JsonValue>};
            });
        log.info('superadmin.mail.materials', {...diagnostic, stage: 'publish', result: 'success', durationMs: Date.now() - started,
            fileCount: manifest.files.length, exportedThreads: manifest.coverage.exportedThreads});
        return {status: 'ok' as const, materialId, manifestUrl: url, fileCount: manifest.files.length, ...manifest.coverage};
    } catch (error) {
        const code = (error as {code?: string})?.code ?? (error as {message?: string})?.message;
        const safeCode = code && /^[A-Z_]{3,48}$/u.test(code) ? code : 'MAIL_MATERIAL_EXPORT_FAILED';
        log.warn('superadmin.mail.materials', {...diagnostic, stage: 'publish', result: 'failure', code: safeCode, durationMs: Date.now() - started});
        if (safeCode === 'MAIL_SOURCE_NOT_FOUND') return {status: 'source_not_found' as const, code: safeCode, complete: false};
        if (safeCode === 'MAIL_QUERY_STALE') return {status: 'stale' as const, code: safeCode, complete: false};
        throw error;
    }
}

function mailEvidence(actorId: string, messages: import('@nestos/mail/contracts').MailSelectedMessage[]) {
    const records: string[] = [], encoder = new TextEncoder();
    let bytes = 2;
    for (const message of messages) {
        const line = JSON.stringify(messageItem(actorId, message)), size = encoder.encode(line).length + 1;
        if (bytes + size > 512 * 1024) break;
        records.push(line);
        bytes += size;
    }
    return {included: records.length, selectionFile: {name: 'mail-selection.json', text: '[' + records.join(',') + ']', type: 'application/json'}};
}
