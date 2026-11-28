import {createModuleLogger} from '@nestos/common';
import {buildConsolidationPrompt, parseConsolidationProposals} from '@nestos/dream';
import type {DreamRunUsage} from '@nestos/dream/vfs';
import type {DreamHarnessSelection, DreamHarnessStage, DreamStageHarnesses} from '@nestos/app-contracts/settings';
import {harnessApprovalDecisions, historyMessages, type HarnessClient, type HarnessHistory} from '@nestos/cells-driver';
import type {ProjectRemoteMountService} from '../projects/remote-mounts';
import type {ConsolidationModel, ProposalDraft} from './consolidation';

const log = createModuleLogger('dream-harness-runner');
const AUTO_APPROVE_PRIORITY = ['allowAllForSession', 'acceptForSession', 'accept', 'allow', 'approve'];

export type DreamScanTrigger = 'manual' | 'auto';

/** Format a readable Harness session title for Dream runs: dream-<projectId>-<manual|auto> <label>-YYYYMMDD-HHmmss. */
export function formatDreamSessionName(projectId: string, trigger: DreamScanTrigger = 'manual', now = new Date(), label = 'scan'): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `dream-${projectId}-${trigger} ${label}-${stamp}`;
}

/** Pick the broadest session-level approval decision offered by the harness. */
export function pickAutoApprovalDecision(offered: unknown): string {
    const options = harnessApprovalDecisions(offered);
    if (!options.length) return 'allowAllForSession';
    return AUTO_APPROVE_PRIORITY.find(candidate => options.includes(candidate)) ?? options[0];
}

export interface DreamHarnessRunResult {
    text: string;
    sessionId: string;
    turnId: string;
    usage: DreamRunUsage;
}

export async function resolveDreamHarness(configHarness: DreamStageHarnesses | undefined,
    readGlobal: ((stage: DreamHarnessStage) => Promise<DreamHarnessSelection | undefined>) | undefined,
    stage: DreamHarnessStage): Promise<DreamHarnessSelection | undefined> {
    return configHarness?.[stage] ?? await readGlobal?.(stage);
}

/** Estimate tokens conservatively from UTF-8 byte length when a harness does not report usage. */
export function estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(new TextEncoder().encode(text).length / 4));
}

/** Execute a single Dream stage prompt directly against the configured project Harness and collect cost/token usage. */
export async function runDreamHarnessPrompt(remote: ProjectRemoteMountService, projectId: string,
    selection: DreamHarnessSelection, prompt: string,
    options?: {operationId?: string; stage?: DreamHarnessStage; trigger?: DreamScanTrigger; sessionName?: string; timeoutMs?: number}): Promise<DreamHarnessRunResult> {
    const started = Date.now(), operationId = options?.operationId ?? 'dream-harness', stage = options?.stage ?? 'observe';
    const mount = remote.list(projectId).find(item => item.at === '/');
    const workspaceId = mount?.serverProjectId;
    if (!workspaceId) throw new Error('DREAM_HARNESS_WORKSPACE_REQUIRED');
    const client = await remote.projectHarness(projectId, {requireRegistered: true});
    try {
        const modelSelection = selection.modelId
            ? {modelId: selection.modelId, ...(selection.reasoningEffort ? {reasoningEffort: selection.reasoningEffort} : {})}
            : undefined;
        const {session} = await client.create(selection.profileId, workspaceId, {approvalPolicy: 'allowAllForSession'});
        const sessionName = options?.sessionName ?? formatDreamSessionName(projectId, options?.trigger ?? 'manual');
        if (typeof client.rename === 'function') {
            await client.rename(selection.profileId, session.id, sessionName).catch(() => {});
        }
        const {turnId} = await client.turn(selection.profileId, session.id, prompt, modelSelection ? {selection: modelSelection} : undefined);
        const text = await waitForAssistantText(client, selection.profileId, session.id, options?.timeoutMs ?? 120000, {operationId, stage});
        const usage = await collectHarnessUsage(client, selection, session.id, prompt, text);
        log.info('dream.harness.run', {operationId, stage, result: 'success', profileId: selection.profileId,
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(usage.costUsd !== undefined ? {costUsd: usage.costUsd} : {}),
            durationMs: Date.now() - started});
        return {text, sessionId: session.id, turnId, usage};
    } catch (error) {
        const code = error instanceof Error && /^DREAM_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_HARNESS_EXECUTION_FAILED';
        log.warn('dream.harness.run', {operationId, stage, result: 'failure', code, durationMs: Date.now() - started});
        throw new Error(code);
    } finally {
        await client.close();
    }
}

async function waitForAssistantText(client: HarnessClient, profileId: string, sessionId: string, timeoutMs: number,
    meta: {operationId: string; stage: DreamHarnessStage}): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    const responded = new Set<string>();
    let cursor: {after: number; eventEpoch: string} | undefined;
    while (Date.now() < deadline) {
        if (typeof client.eventSnapshot === 'function' && typeof client.respond === 'function') {
            cursor = await autoApprovePending(client, profileId, sessionId, cursor, responded, meta);
        }
        const inspected = client.inspect ? (await client.inspect(profileId, sessionId)).session : undefined;
        const history = await client.read(profileId, sessionId);
        const latest = extractAssistantText(history);
        const sessionState = (inspected ?? (history as {session?: unknown})?.session) as {status?: string | null; activeTurnId?: string | null; lastTurnResult?: string} | undefined;
        const running = sessionState?.status === 'active' || sessionState?.status === 'running' || !!sessionState?.activeTurnId;
        if (!running && latest) return latest;
        if (!running && (sessionState?.lastTurnResult === 'failed' || sessionState?.lastTurnResult === 'cancelled')) {
            log.warn('dream.harness.turnFailed', {operationId: meta.operationId, stage: meta.stage, sessionId, lastTurnResult: sessionState.lastTurnResult});
            throw new Error('DREAM_HARNESS_EXECUTION_FAILED');
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('DREAM_HARNESS_TIMEOUT');
}

async function autoApprovePending(client: HarnessClient, profileId: string, sessionId: string,
    cursor: {after: number; eventEpoch: string} | undefined, responded: Set<string>,
    meta: {operationId: string; stage: DreamHarnessStage}): Promise<{after: number; eventEpoch: string} | undefined> {
    const page = await client.eventSnapshot(profileId, cursor, {sessionId}).catch(() => undefined);
    if (!page) return cursor;
    for (const req of page.requests ?? []) {
        if (req.id === undefined || req.method === 'item/tool/requestUserInput') continue;
        if (req.params?.threadId && req.params.threadId !== sessionId) continue;
        const key = `${typeof req.id}:${req.id}`;
        if (responded.has(key)) continue;
        const decision = pickAutoApprovalDecision(req.params?.decisions ?? req.params?.availableDecisions);
        try {
            await client.respond(profileId, req.id, {decision});
            responded.add(key);
            log.info('dream.harness.autoApprove', {operationId: meta.operationId, stage: meta.stage, sessionId, method: req.method, decision});
        } catch (error) {
            log.warn('dream.harness.autoApprove', {operationId: meta.operationId, stage: meta.stage, sessionId, method: req.method, decision,
                result: 'failure', error: error instanceof Error ? error.message : String(error)});
        }
    }
    return {after: page.cursor, eventEpoch: page.epoch};
}

export function extractAssistantText(history: unknown): string {
    if (history && typeof history === 'object' && Array.isArray((history as HarnessHistory).turns)) {
        const messages = historyMessages(history as HarnessHistory);
        for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i];
            if (msg.role === 'assistant' && !msg.contentPartKinds?.includes('assistant.reasoning') && msg.text.trim()) {
                return msg.text.trim();
            }
        }
    }
    const items = (history as {items?: Array<{role?: string; kind?: string; text?: string; content?: string}>})?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if ((item.role === 'assistant' || item.kind === 'assistant' || item.kind === 'message') && typeof (item.text ?? item.content) === 'string') {
            const value = (item.text ?? item.content)!.trim();
            if (value) return value;
        }
    }
    return '';
}

async function collectHarnessUsage(client: HarnessClient, selection: DreamHarnessSelection,
    sessionId: string, prompt: string, reply: string): Promise<DreamRunUsage> {
    const [usageResult, metricsResult] = await Promise.all([
        client.usage?.(selection.profileId, sessionId).catch(() => undefined),
        client.metrics?.(selection.profileId, sessionId).catch(() => undefined),
    ]);
    const costUsd = metricsResult?.cost?.amountUsd;
    if (usageResult?.totals) {
        const t = usageResult.totals;
        return {
            inputTokens: t.inputTokens,
            outputTokens: t.outputTokens,
            ...(t.cacheReadTokens ? {cacheReadTokens: t.cacheReadTokens} : {}),
            ...(t.cacheWriteTokens ? {cacheWriteTokens: t.cacheWriteTokens} : {}),
            ...(t.reasoningTokens ? {reasoningTokens: t.reasoningTokens} : {}),
            ...(costUsd !== undefined ? {costUsd} : {}),
            profileId: selection.profileId,
            ...(selection.modelId ? {modelId: selection.modelId} : {}),
        };
    }
    return {
        inputTokens: estimateTokens(prompt),
        outputTokens: estimateTokens(reply),
        estimated: true,
        ...(costUsd !== undefined ? {costUsd} : {}),
        profileId: selection.profileId,
        ...(selection.modelId ? {modelId: selection.modelId} : {}),
    };
}

/** Consolidation model backed directly by the configured consolidate-stage Harness. */
export class DreamHarnessConsolidationModel implements ConsolidationModel {
    private lastUsage?: DreamRunUsage;
    constructor(private readonly remote: ProjectRemoteMountService, private readonly projectId: string,
        private readonly selection: DreamHarnessSelection, private readonly trigger: DreamScanTrigger = 'manual') {}

    usage(): DreamRunUsage | undefined {return this.lastUsage;}

    async run(input: Parameters<ConsolidationModel['run']>[0]): Promise<ProposalDraft[]> {
        const prompt = buildConsolidationPrompt(input);
        const result = await runDreamHarnessPrompt(this.remote, this.projectId, this.selection, prompt, {
            operationId: input.operationId, stage: 'consolidate', trigger: this.trigger, timeoutMs: 150000,
        });
        this.lastUsage = result.usage;
        return parseConsolidationProposals(extractJsonBlock(result.text));
    }
}

/** Extract a JSON object from raw or markdown-fenced model output. */
export function extractJsonBlock(raw: string): string {
    const trimmed = raw.trim();
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    return fence ? fence[1].trim() : trimmed;
}
