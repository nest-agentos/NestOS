import {createModuleLogger} from '@nestos/common';
import {buildConsolidationPrompt, parseConsolidationProposals} from '@nestos/dream';
import type {DreamRunUsage} from '@nestos/dream/vfs';
import type {DreamHarnessSelection, DreamHarnessStage, DreamStageHarnesses} from '@nestos/app-contracts/settings';
import type {HarnessClient} from '@nestos/cells-driver';
import type {ProjectRemoteMountService} from '../projects/remote-mounts';
import type {ConsolidationModel, ProposalDraft} from './consolidation';

const log = createModuleLogger('dream-harness-runner');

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
    options?: {operationId?: string; stage?: DreamHarnessStage; timeoutMs?: number}): Promise<DreamHarnessRunResult> {
    const started = Date.now(), operationId = options?.operationId ?? 'dream-harness', stage = options?.stage ?? 'observe';
    const mount = remote.list(projectId).find(item => item.at === '/');
    const workspaceId = mount?.serverProjectId;
    if (!workspaceId) throw new Error('DREAM_HARNESS_WORKSPACE_REQUIRED');
    const client = await remote.projectHarness(projectId, {requireRegistered: true});
    try {
        const modelSelection = selection.modelId
            ? {modelId: selection.modelId, ...(selection.reasoningEffort ? {reasoningEffort: selection.reasoningEffort} : {})}
            : undefined;
        const {session} = await client.create(selection.profileId, workspaceId);
        const {turnId} = await client.turn(selection.profileId, session.id, prompt, modelSelection ? {selection: modelSelection} : undefined);
        const text = await waitForAssistantText(client, selection.profileId, session.id, options?.timeoutMs ?? 120000);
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

async function waitForAssistantText(client: HarnessClient, profileId: string, sessionId: string, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const inspected = client.inspect ? (await client.inspect(profileId, sessionId)).session : undefined;
        const history = await client.read(profileId, sessionId);
        const latest = extractAssistantText(history);
        const status = (inspected as {status?: string; activeTurnId?: string | null} | undefined);
        const running = status?.status === 'running' || !!status?.activeTurnId;
        if (!running && latest) return latest;
        await new Promise(resolve => setTimeout(resolve, 400));
    }
    throw new Error('DREAM_HARNESS_TIMEOUT');
}

function extractAssistantText(history: unknown): string {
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
        private readonly selection: DreamHarnessSelection) {}

    usage(): DreamRunUsage | undefined {return this.lastUsage;}

    async run(input: Parameters<ConsolidationModel['run']>[0]): Promise<ProposalDraft[]> {
        const prompt = buildConsolidationPrompt(input);
        const result = await runDreamHarnessPrompt(this.remote, this.projectId, this.selection, prompt, {
            operationId: input.operationId, stage: 'consolidate', timeoutMs: 150000,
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
