import {randomUUID} from 'node:crypto';
import {SUPERADMIN_PROJECT_ID, type SuperadminPort} from '@nestos/app-contracts/superadmin';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {openCliApplication} from './application-host';
import type {CommandOptions} from './commands';
import {recordRuntimeDiagnostic} from './diagnostics';

const flags = new Set(['connect','clientCert','clientKey','caCert','json']);
const actions = new Set(['mail.archive','session.archive','swarm.archive','mail.delete','mail.google']);
const unavailable = () => new Error('待确认操作不可用或已过期，请使用本人身份登录 NestOS 工作台核对。');

function verifyLocator(input: string[], options: CommandOptions) {
    if (input.length !== 1 || !/^[a-f0-9]{64}$/.test(input[0]) || Object.keys(options).some(key => !flags.has(key)))
        throw new Error('请提供有效的确认码。此命令仅用于查找待确认操作。');
    if (!options.connect || !options.clientCert || !options.clientKey || !options.caCert)
        throw new Error('请通过 --connect、--client-cert、--client-key 和 --ca-cert 指定本人独立的 HTTPS 登录凭据。');
    let endpoint: URL;
    try {endpoint = new URL(options.connect);} catch {throw unavailable();}
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/')
        throw unavailable();
    return endpoint.origin;
}

/** Possession of a code or certificate file never constitutes human approval. */
export async function locateApproval(input: string[], options: CommandOptions) {
    const started = Date.now(), operationId = randomUUID(), operation = 'approval.locate';
    let stage = 'validate';
    try {
        const origin = verifyLocator(input, options);
        stage = 'authenticate';
        const application = await openCliApplication(options, undefined, true);
        try {
            const service = application.client.backend.superadmin;
            if (!service || !application.userId) throw unavailable();
            stage = 'locate';
            const result = await pendingApproval(service, application.userId, input[0], origin);
            recordRuntimeDiagnostic(operation, {operationId, stage, result:'pending', durationMs:Date.now() - started});
            return result;
        } finally {await application.close();}
    } catch (error) {
        const code = {validate:'INVALID_LOCATOR',authenticate:'LOGIN_FAILED',locate:'APPROVAL_UNAVAILABLE'}[stage];
        recordRuntimeDiagnostic(operation, {operationId, stage, result:'failure', code, durationMs:Date.now() - started});
        throw stage === 'validate' ? error : unavailable();
    }
}

async function pendingApproval(service: Pick<SuperadminPort,'capabilities'|'getConfirmation'>, user: string, id: string, origin: string) {
    const [caps, record] = await Promise.all([service.capabilities(), service.getConfirmation(id)]);
    if (!caps.canView || !caps.canOperate || !record || record.initiatorId !== user || record.requestId !== id ||
        record.authorizationRevision !== caps.authorizationRevision || record.status !== 'pending' || record.confirmedBy ||
        !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= Date.now()) throw unavailable();
    const grant = record.params.mcpDelegation as {branch?: string; grantId?: string} | undefined;
    if (!record.sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(record.sessionId) || !actions.has(record.action) ||
        !grant?.grantId || !grant.branch || !/^[\p{L}\p{N}_][\p{L}\p{N}./_-]{0,159}$/u.test(grant.branch)) throw unavailable();
    const session = record.sessionId + '?branch=' + encodeURIComponent(grant.branch);
    const workbench = new URL(workbenchHash(session, SUPERADMIN_PROJECT_ID), origin).href;
    return {status:'pending_confirmation', workbench, matched:record.items.length, expiresAt:record.expiresAt,
        message:'尚未批准。请在可信设备上独立登录工作台，核对动作、账号和完整目标后批准或拒绝。'};
}
