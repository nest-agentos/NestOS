import {resolveBrowserTarget, sessionMonitorBatchSize} from '@nestos/app-contracts';
import type {LocalApplicationServices, SessionMonitorInterest, SessionMonitorPage, SessionMonitorPhase, SessionMonitorResult} from '@nestos/app-contracts/services';
import type {SessionActivity} from '@nestos/durable-kernel/contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {RoundLog} from '@nestos/llm-session';
import {assistantResponseText, type Round} from '@nestos/llm-session/contracts';
import {FSError} from '@nestos/vfs-core';
import {isRoomExecutionSession} from '../rooms/execution-session';
import {isSuperadminSessionFolder} from '../superadmin/session-context';

const log = createModuleLogger('session-monitor');
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const pageSize = 12;
const textLimit = 16_384;

export async function readSessionMonitor(services: LocalApplicationServices, interests: SessionMonitorInterest[]): Promise<SessionMonitorResult[]> {
    if (!Array.isArray(interests) || interests.length > sessionMonitorBatchSize || interests.some(interest => !validInterest(interest)))
        throw new FSError('EINVAL', 'Invalid session monitor interests');
    return Promise.all(interests.map(interest => readCard(services, interest)));
}

function nativeTarget(path: unknown) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096) return;
    try {
        const target = resolveBrowserTarget(path);
        if (target.kind === 'remote' && target.profileId && target.nativeSessionId)
            return {folder: target.folder, profileId: target.profileId, sessionId: target.nativeSessionId};
    } catch { /* Reject malformed resource paths. */ }
}

function validInterest(interest: SessionMonitorInterest): boolean {
    if (!interest) return false;
    if (nativeTarget(interest.sessionId)) return interest.before === undefined
        || typeof interest.before === 'string' && interest.before.length <= 4096;
    return validId(interest.sessionId) && !isRoomExecutionSession(interest.sessionId)
        && (interest.before === undefined || validId(interest.before) && typeof interest.branch === 'string' && interest.branch.length <= 256);
}

async function readCard(services: LocalApplicationServices, interest: SessionMonitorInterest): Promise<SessionMonitorResult> {
    const started = performance.now(), operationId = randomUUID();
    const metadata = {operationId, stage: interest.before ? 'history' : 'latest'};
    try {
        const native = nativeTarget(interest.sessionId);
        const page = native ? await readNativePage(services, native, interest.before) : await readPage(services, interest);
        log.debug('session-monitor.read', {...metadata, result: 'success', count: page.output.length, durationMs: Math.round(performance.now() - started)});
        return {sessionId: interest.sessionId, page};
    } catch (error) {
        const raw = (error as {code?: unknown} | null)?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'SESSION_MONITOR_READ_FAILED';
        log.warn('session-monitor.read', {...metadata, result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        return {sessionId: interest.sessionId, code};
    }
}

export function phaseFromNativeSession(session: {
    status?: string | null;
    activeTurnId?: string | null;
    lastTurnResult?: string | null;
    statusDetails?: {activeFlags?: readonly string[]} | null;
}): SessionMonitorPhase {
    const flags = session.statusDetails?.activeFlags ?? [];
    if (flags.some(flag => /approval/i.test(flag))) return 'waiting-approval';
    if (flags.some(flag => /input/i.test(flag))) return 'waiting-input';
    if (flags.some(flag => /block/i.test(flag))) return 'blocked';
    if (session.activeTurnId || session.status === 'active') return 'running';
    if (session.status === 'systemError' || session.lastTurnResult === 'failed') return 'failed';
    if (session.lastTurnResult === 'completed' || session.lastTurnResult === 'succeeded') return 'completed';
    if (session.lastTurnResult === 'cancelled' || session.lastTurnResult === 'interrupted') return 'cancelled';
    return 'idle';
}

export function phaseFromLocalActivity(raw: unknown, fallbackRoundStatus?: string): SessionMonitorPhase {
    const activity = raw && typeof raw === 'object' && 'counts' in raw && 'pending' in raw ? raw as SessionActivity : undefined;
    if (activity) {
        if (activity.pending.approval > 0) return 'waiting-approval';
        if (activity.pending.input > 0) return 'waiting-input';
        if (activity.counts.blocked > 0) return 'blocked';
        if (activity.counts.running > 0 || activity.counts.queued > 0 || activity.counts.created > 0) return 'running';
        if (activity.counts.paused > 0 || activity.sessionStatus === 'suspended') return 'paused';
        if (activity.counts.waiting > 0) return 'waiting';
        if (activity.latestExit?.status === 'failed') return 'failed';
        if (activity.latestExit?.status === 'succeeded') return 'completed';
        if (activity.latestExit?.status === 'cancelled') return 'cancelled';
    }
    if (fallbackRoundStatus === 'running' || fallbackRoundStatus === 'waiting' || fallbackRoundStatus === 'failed'
        || fallbackRoundStatus === 'completed' || fallbackRoundStatus === 'cancelled') return fallbackRoundStatus;
    return 'idle';
}

function pendingSummary(activity?: SessionActivity): SessionMonitorPage['pending'] {
    if (!activity) return undefined;
    const pending: NonNullable<SessionMonitorPage['pending']> = {};
    if (activity.pending.approval > 0) pending.approval = activity.pending.approval;
    if (activity.pending.input > 0) pending.input = activity.pending.input;
    if (activity.counts.blocked > 0) pending.blocked = activity.counts.blocked;
    return Object.keys(pending).length ? pending : undefined;
}

async function readNativePage(services: LocalApplicationServices, target: NonNullable<ReturnType<typeof nativeTarget>>,
    before?: string): Promise<SessionMonitorPage> {
    const project = await services.projects.forFolder(target.folder), remote = services.projects.remoteMounts;
    if (!project || project.path !== target.folder || !remote) throw new FSError('ENOENT', 'Native project unavailable');
    const client = await remote.projectHarness(project.project.id, {requireRegistered: true, timeoutMs: 8000});
    try {
        if (!client.digest) throw new FSError('ECAPABILITY', 'Native output preview unavailable');
        const {session, messages, nextCursor} = await client.digest(target.profileId, target.sessionId, {cursor: before, timeoutMs: 8000});
        const phase = phaseFromNativeSession(session);
        const activityAt = typeof session.updatedAt === 'number' && session.updatedAt > 0 ? session.updatedAt : undefined;
        return {title: session.title, branch: session.branchName ?? 'native', phase, before: nextCursor ?? undefined,
            ...(activityAt ? {activityAt} : {}),
            output: messages.filter(item => item.role === 'assistant').map(item => ({id: item.id, text: clip(item.text)}))};
    } finally {await client.close();}
}

async function readPage(services: LocalApplicationServices, interest: SessionMonitorInterest): Promise<SessionMonitorPage> {
    const {sessionId, before} = interest, repository = services.sessionRepository;
    const manifest = await repository.getManifest(sessionId);
    if (isSuperadminSessionFolder(manifest.folder)) throw new FSError('EACCES', 'Session monitor requires a project session');
    const branch = manifest.currentBranch;
    if (before && branch !== interest.branch) throw new FSError('EINVAL', 'Session branch changed');
    const [{headRound, headStatus, ...history}, activity] = await Promise.all([
        readOutput(new RoundLog(repository, sessionId), manifest, before),
        before ? undefined : readActivity(services.kernel.kernel, sessionId),
    ]);
    const phase = phaseFromLocalActivity(activity, headStatus);
    if (headRound && !before) {
        const text = await readLiveOutput(services.kernel.kernel, sessionId, headRound);
        if (text) history.output.push({id: headRound.id, text});
    }
    const activityAt = activity?.lastActivityAt || manifest.updatedAt || undefined;
    const pending = pendingSummary(activity);
    return {title: manifest.title, branch, ...history, phase, ...(activityAt ? {activityAt} : {}), ...(pending ? {pending} : {})};
}

async function readOutput(log: RoundLog, manifest: Awaited<ReturnType<LocalApplicationServices['sessionRepository']['getManifest']>>, before?: string) {
    const branch = manifest.currentBranch;
    const seen = new Set<string>(), output: SessionMonitorPage['output'] = [];
    let current = before ?? manifest.currentHead, headRound: Round | undefined, headStatus: string | undefined;
    while (current && seen.size < pageSize && !seen.has(current)) {
        seen.add(current);
        const round = await log.readRound(current, branch, manifest);
        if (!round) break;
        if (!round._deleted && round.exposure !== 'internal') {
            if (!headStatus && !before) headStatus = round.status;
            const text = assistantResponseText(round);
            if (text) output.unshift({id: round.id, text: clip(text)});
            else if (seen.size === 1 && (round.status === 'running' || round.status === 'waiting')) headRound = round;
        }
        current = round.historyParentIds[0] ?? null;
    }
    return {output, headRound, headStatus, before: current && !seen.has(current) ? current : undefined};
}

type Kernel = LocalApplicationServices['kernel']['kernel'];
async function readActivity(kernel: Kernel, sessionId: string) {
    try {return await kernel.sessionActivity?.(sessionId);}
    catch (error) {
        if (['ENOENT', 'SESSION_NOT_FOUND'].includes(String((error as {code?: unknown})?.code))) return undefined;
        throw error;
    }
}

function clip(text: string) {
    return text.length > textLimit ? text.slice(0, textLimit) + '…' : text;
}

const eventWindow = 128;
async function readLiveOutput(kernel: Kernel, sessionId: string, round: Round): Promise<string> {
    const taskId = round.executions.find(item => item.role === 'primary')?.taskId;
    if (!taskId) return '';
    const first = await kernel.taskEventPage(sessionId, taskId, {limit: 1}).catch(error => {
        if (['ENOENT', 'SESSION_NOT_FOUND', 'TASK_NOT_FOUND'].includes(String((error as {code?: unknown})?.code))) return undefined;
        throw error;
    });
    if (!first?.throughIndex) return '';
    const afterIndex = Math.max(0, first.throughIndex - eventWindow);
    const page = await kernel.taskEventPage(sessionId, taskId, {afterIndex, throughIndex: first.throughIndex, limit: eventWindow});
    let text = '';
    for (const envelope of page.items) {
        const event = envelope.payload as {type?: string; delta?: string; effectId?: string} | null;
        if (envelope.type === 'effect.retry.scheduled' && event?.effectId?.startsWith('llm-')) text = '';
        if (envelope.type === 'agent.event' && event?.type === 'llm:request') text = '';
        if (envelope.type === 'agent.event' && event?.type === 'stream:content' && typeof event.delta === 'string')
            text = (text + event.delta).slice(-textLimit);
    }
    return text ? (afterIndex > 0 ? '…' : '') + text : '';
}
