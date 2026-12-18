import {sessionBoardSummary} from '../session/blackboard';
import {resolveBrowserTarget, sessionMonitorBatchSize} from '@nestos/app-contracts';
import type {LocalApplicationServices, SessionMonitorActivity, SessionMonitorInterest, SessionMonitorPage, SessionMonitorPhase, SessionMonitorResult} from '@nestos/app-contracts/services';
import type {HarnessObservation} from '@nestos/cells-driver';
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

const ACTIVE_PHASES = new Set<SessionMonitorPhase>(['waiting-approval', 'waiting-input', 'blocked', 'waiting', 'running']);

export function phaseFromNativeObservation(observation?: HarnessObservation): SessionMonitorPhase | undefined {
    if (!observation || observation.stale || observation.connection !== 'online') return undefined;
    if (observation.execution === 'waiting-approval') return 'waiting-approval';
    if (observation.execution === 'waiting-input') return 'waiting-input';
    if (observation.execution === 'running' || observation.activeTurnId) return 'running';
    if (observation.nativeError || observation.lastResult === 'failed') return 'failed';
    if (observation.lastResult === 'completed') return 'completed';
    if (observation.lastResult === 'cancelled') return 'cancelled';
    return observation.execution === 'idle' ? 'idle' : undefined;
}

export function mergeNativeMonitorState(
    session: {
        status?: string | null;
        activeTurnId?: string | null;
        lastTurnResult?: string | null;
        updatedAt?: number | null;
        statusDetails?: {activeFlags?: readonly string[]} | null;
    },
    observation?: HarnessObservation,
): {phase: SessionMonitorPhase; activity?: SessionMonitorActivity; activityAt?: number} {
    const sessionPhase = phaseFromNativeSession(session);
    const obsPhase = phaseFromNativeObservation(observation);
    let phase: SessionMonitorPhase;
    if (ACTIVE_PHASES.has(sessionPhase)) phase = sessionPhase;
    else if (obsPhase && ACTIVE_PHASES.has(obsPhase)) phase = obsPhase;
    else if (sessionPhase !== 'idle') phase = sessionPhase;
    else phase = obsPhase ?? 'idle';

    const activity = phase === 'running' ? observation?.activity?.phase : undefined;
    const latestAt = Math.max(
        typeof session.updatedAt === 'number' && session.updatedAt > 0 ? session.updatedAt : 0,
        typeof observation?.activity?.updatedAt === 'number' && observation.activity.updatedAt > 0 ? observation.activity.updatedAt : 0,
    );
    return {phase, ...(activity ? {activity} : {}), ...(latestAt > 0 ? {activityAt: latestAt} : {})};
}

async function readNativeObservation(services: LocalApplicationServices, projectId: string, profileId: string, sessionId: string): Promise<HarnessObservation | undefined> {
    const status = services.projects.remoteMounts?.sessionStatus;
    if (!status) return undefined;
    let observation = status.get(projectId, profileId, sessionId);
    if (!observation || observation.stale || Date.now() - observation.observedAt >= 5_000) {
        await status.read?.(projectId).catch(() => {});
        observation = status.get(projectId, profileId, sessionId);
    }
    return observation;
}

async function readNativePage(services: LocalApplicationServices, target: NonNullable<ReturnType<typeof nativeTarget>>,
    before?: string): Promise<SessionMonitorPage> {
    const project = await services.projects.forFolder(target.folder), remote = services.projects.remoteMounts;
    if (!project || project.path !== target.folder || !remote) throw new FSError('ENOENT', 'Native project unavailable');
    const client = await remote.projectHarness(project.project.id, {requireRegistered: true, timeoutMs: 8000});
    try {
        if (!client.digest) throw new FSError('ECAPABILITY', 'Native output preview unavailable');
        const [{session, messages, nextCursor}, observation] = await Promise.all([
            client.digest(target.profileId, target.sessionId, {cursor: before, timeoutMs: 8000}),
            before ? Promise.resolve(undefined) : readNativeObservation(services, project.project.id, target.profileId, target.sessionId),
        ]);
        const merged = mergeNativeMonitorState(session, observation);
        return {title: session.title, branch: session.branchName ?? 'native', ...merged, before: nextCursor ?? undefined,
            output: messages.filter(item => item.role === 'assistant').map(item => ({id: item.id, text: clip(item.text)}))};
    } finally {await client.close();}
}

async function readPage(services: LocalApplicationServices, interest: SessionMonitorInterest): Promise<SessionMonitorPage> {
    const {sessionId, before} = interest, repository = services.sessionRepository;
    const manifest = await repository.getManifest(sessionId);
    if (isSuperadminSessionFolder(manifest.folder)) throw new FSError('EACCES', 'Session monitor requires a project session');
    const branch = manifest.currentBranch;
    if (before && branch !== interest.branch) throw new FSError('EINVAL', 'Session branch changed');
    const [{headRound, headStatus, ...history}, activity, blackboard] = await Promise.all([
        readOutput(new RoundLog(repository, sessionId), manifest, before),
        before ? undefined : readActivity(services.kernel.kernel, sessionId),
        before || manifest.archivedAt !== undefined ? undefined : sessionBoardSummary(services.kernel.kernel, sessionId, branch),
    ]);
    const phase = phaseFromLocalActivity(activity, headStatus);
    const wait = await waitingDetail(services.kernel.kernel, sessionId, headRound, phase);
    let liveActivity: SessionMonitorActivity | undefined;
    let liveAt = 0;
    if (headRound && !before && (ACTIVE_PHASES.has(phase) || headRound.status === 'running' || headRound.status === 'waiting')) {
        const live = await readLiveOutput(services.kernel.kernel, sessionId, headRound);
        liveActivity = phase === 'running' ? live.activity : undefined;
        liveAt = live.occurredAt ?? 0;
        if (live.text) {
            const index = history.output.findIndex(item => item.id === headRound.id);
            if (index >= 0) history.output[index] = {id: headRound.id, text: live.text};
            else history.output.push({id: headRound.id, text: live.text});
        }
    }
    const activityAt = Math.max(activity?.lastActivityAt ?? 0, liveAt, manifest.updatedAt ?? 0, blackboard?.updatedAt ?? 0) || undefined;
    const pending = pendingSummary(activity);
    return {title: manifest.title, branch, ...history, phase, ...(liveActivity ? {activity: liveActivity} : {}),
        ...(blackboard && {blackboard}), ...(wait && {wait}), ...(activityAt ? {activityAt} : {}), ...(pending ? {pending} : {})};
}

async function waitingDetail(kernel: Kernel, sessionId: string, round: Round | undefined,
    phase: SessionMonitorPhase): Promise<SessionMonitorPage['wait']> {
    if (!['blocked','waiting-input','waiting-approval'].includes(phase)) return;
    const id = round?.executions.find(item => item.role === 'primary')?.taskId;
    if (!id || !kernel.task) return;
    const task = await kernel.task(sessionId, id).catch(() => undefined);
    if (!task || ['succeeded','failed','cancelled'].includes(task.status)) return;
    if (phase === 'blocked') {
        if (task.blockedReason === 'program-unavailable') return {reason: 'program-unavailable'};
        if (Object.values(task.effects).some(effect => effect.status === 'indeterminate')) return {reason: 'effect-indeterminate'};
        return;
    }
    const reason = phase === 'waiting-approval' ? 'approval' : 'input';
    const times = Object.values(task.interactions).filter(row => row.status === 'pending' && row.kind === reason)
        .map(row => row.requestedAt).filter(time => Number.isFinite(time) && time > 0);
    if (times.length) return {reason, since: Math.min(...times)};
}

async function readOutput(log: RoundLog, manifest: Awaited<ReturnType<LocalApplicationServices['sessionRepository']['getManifest']>>, before?: string) {
    const branch = manifest.currentBranch;
    const seen = new Set<string>(), output: SessionMonitorPage['output'] = [];
    let current = before ?? manifest.currentHead, headRound: Round | undefined, headStatus: string | undefined;
    let firstVisible = true;
    while (current && seen.size < pageSize && !seen.has(current)) {
        seen.add(current);
        const round = await log.readRound(current, branch, manifest);
        if (!round) break;
        if (!round._deleted && round.exposure !== 'internal') {
            if (firstVisible && !before) {
                firstVisible = false;
                headStatus = round.status;
                if (round.status === 'running' || round.status === 'waiting' || round.executions.length > 0) headRound = round;
            }
            const text = assistantResponseText(round);
            if (text) output.unshift({id: round.id, text: clip(text)});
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
async function readLiveOutput(kernel: Kernel, sessionId: string, round: Round): Promise<{text: string; activity?: SessionMonitorActivity; occurredAt?: number}> {
    const taskId = round.executions.find(item => item.role === 'primary')?.taskId;
    if (!taskId) return {text: ''};
    const first = await kernel.taskEventPage(sessionId, taskId, {limit: 1}).catch(error => {
        if (['ENOENT', 'SESSION_NOT_FOUND', 'TASK_NOT_FOUND'].includes(String((error as {code?: unknown})?.code))) return undefined;
        throw error;
    });
    if (!first?.throughIndex) return {text: ''};
    const afterIndex = Math.max(0, first.throughIndex - eventWindow);
    const page = await kernel.taskEventPage(sessionId, taskId, {afterIndex, throughIndex: first.throughIndex, limit: eventWindow});
    let text = '';
    let activity: SessionMonitorActivity | undefined;
    let occurredAt: number | undefined;
    for (const envelope of page.items) {
        if (typeof envelope.occurredAt === 'number' && envelope.occurredAt > 0) occurredAt = envelope.occurredAt;
        const event = envelope.payload as {type?: string; delta?: string; effectId?: string} | null;
        if (envelope.type === 'effect.retry.scheduled' && event?.effectId?.startsWith('llm-')) {text = ''; activity = 'working';}
        if (envelope.type !== 'agent.event' || !event?.type) continue;
        if (event.type === 'llm:request') {text = ''; activity = 'working';}
        else if (event.type === 'stream:thinking') activity = 'reasoning';
        else if (event.type.startsWith('tool:')) activity = 'tool';
        else if (event.type === 'stream:content' && typeof event.delta === 'string') {
            text = (text + event.delta).slice(-textLimit);
            activity = 'responding';
        }
    }
    return {text: text ? (afterIndex > 0 ? '…' : '') + text : '', activity, occurredAt};
}
