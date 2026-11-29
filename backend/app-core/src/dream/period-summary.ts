import {createModuleLogger, sha256HexSync} from '@nestos/common';
import {buildPeriodSummaryPrompt, parsePeriodSummary, type DreamSummaryPeriod} from '@nestos/dream';
import type {DreamPeriodSummaryRecord} from '@nestos/dream/vfs';
import type {DreamHarnessSelection, DreamHarnessStage} from '@nestos/app-contracts/settings';
import type {ProjectRemoteMountService} from '../projects/remote-mounts';
import type {DreamConfigRecord, DreamPeriodSummaryConfig} from './config-store';
import type {DreamEvidenceStore} from './evidence-store';
import {extractJsonBlock, formatDreamSessionName, resolveDreamHarness, runDreamHarnessPrompt, type DreamScanTrigger} from './harness-runner';

const log = createModuleLogger('dream-period-summary');

interface LocalDateParts {year: number; month: number; day: number; weekday: number; lastDayOfMonth: number}

function localDateParts(now: Date, timeZone?: string): LocalDateParts {
    const fmt = new Intl.DateTimeFormat('en-CA', {
        ...(timeZone ? {timeZone} : {}),
        year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    });
    const parts = fmt.formatToParts(now);
    const num = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
    const year = num('year'), month = num('month'), day = num('day');
    const wdMap: Record<string, number> = {Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6};
    const wdRaw = parts.find(p => p.type === 'weekday')?.value ?? 'Sun';
    const weekday = wdMap[wdRaw] ?? now.getDay();
    const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return {year, month, day, weekday, lastDayOfMonth};
}

function isoWeekKey(year: number, month: number, day: number): string {
    const date = new Date(Date.UTC(year, month - 1, day));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
    return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Compute period key and window [fromAt, toAt] for weekly or monthly digest. */
export function computePeriodWindow(period: DreamSummaryPeriod, now = new Date(), timeZone?: string): {periodKey: string; fromAt: number; toAt: number} {
    const parts = localDateParts(now, timeZone);
    const toAt = now.getTime();
    if (period === 'weekly') {
        return {periodKey: isoWeekKey(parts.year, parts.month, parts.day), fromAt: toAt - 7 * 86400_000, toAt};
    }
    const periodKey = `${parts.year}-${String(parts.month).padStart(2, '0')}`;
    const fromAt = Date.UTC(parts.year, parts.month - 1, 1);
    return {periodKey, fromAt, toAt};
}

/** Return which summary periods are due on the given date according to configured schedule. */
export function dueSummaryPeriods(config: DreamPeriodSummaryConfig | undefined, now = new Date(), timeZone?: string): DreamSummaryPeriod[] {
    if (!config) return [];
    const parts = localDateParts(now, timeZone);
    const due: DreamSummaryPeriod[] = [];
    if (config.weekly?.enabled && parts.weekday === config.weekly.weekday) due.push('weekly');
    if (config.monthly?.enabled) {
        const targetDay = Math.min(config.monthly.monthDay, parts.lastDayOfMonth);
        if (parts.day === targetDay) due.push('monthly');
    }
    return due;
}

export async function executeDreamPeriodSummary(input: {
    owner: string;
    projectName?: string;
    dream: string;
    operationId: string;
    period: DreamSummaryPeriod;
    trigger: DreamScanTrigger;
    config: DreamConfigRecord;
    evidence: DreamEvidenceStore;
    remote: ProjectRemoteMountService;
    readRun?: (operationId: string) => Promise<{findings: Array<{kind: string; content: string}>} | null>;
    readHarnessDefault?: (stage: DreamHarnessStage) => Promise<DreamHarnessSelection | undefined>;
    now?: Date;
}): Promise<DreamPeriodSummaryRecord> {
    const started = Date.now();
    const now = input.now ?? new Date();
    const timeZone = input.config.config.schedule?.timeZone;
    const {periodKey, fromAt, toAt} = computePeriodWindow(input.period, now, timeZone);
    const harness = await resolveDreamHarness(input.config.config.harness, input.readHarnessDefault, 'consolidate')
        ?? await resolveDreamHarness(input.config.config.harness, input.readHarnessDefault, 'observe');
    if (!harness) throw new Error('DREAM_HARNESS_NOT_CONFIGURED');

    const active = await input.evidence.activeMemory(input.owner, input.dream, async () => {}).catch(() => null);
    const activeMemory = (active?.topics ?? []).slice(0, 60).map(topic => ({
        id: topic.id,
        kind: topic.kind ?? 'topic',
        ...(topic.title ? {title: topic.title} : {}),
        content: topic.content.slice(0, 600),
    }));

    const history = await input.evidence.history(input.owner, input.dream);
    const periodRuns = history.items.filter(item => item.state === 'settled' && item.startedAt >= fromAt && item.startedAt <= toAt).slice(0, 30);
    const recentRuns: Array<{startedAt: number; findings: Array<{kind: string; content: string}>}> = [];
    for (const run of periodRuns) {
        const detail = input.readRun ? await input.readRun(run.operationId).catch(() => null) : null;
        if (!detail?.findings.length) continue;
        recentRuns.push({
            startedAt: run.startedAt,
            findings: detail.findings.slice(0, 12).map(f => ({kind: f.kind, content: f.content.slice(0, 400)})),
        });
    }

    const prompt = buildPeriodSummaryPrompt({
        period: input.period,
        periodKey,
        projectName: input.config.config.name,
        focus: input.config.config.consolidation?.focus,
        activeMemory,
        recentRuns,
    });
    const sessionName = formatDreamSessionName(input.projectName ?? input.config.config.name, input.period, toAt, timeZone);
    const reply = await runDreamHarnessPrompt(input.remote, input.owner, harness, prompt, {
        operationId: input.operationId, stage: 'consolidate', trigger: input.trigger, sessionName, timeoutMs: 150000,
    });
    const parsed = parsePeriodSummary(extractJsonBlock(reply.text));
    const record: DreamPeriodSummaryRecord = {
        id: 'ps-' + sha256HexSync(JSON.stringify([input.owner, input.dream, input.period, periodKey])).slice(0, 16),
        period: input.period,
        periodKey,
        fromAt,
        toAt,
        createdAt: now.getTime(),
        summary: parsed.summary,
        highlights: parsed.highlights,
        openQuestions: parsed.openQuestions,
        cleanupRecommendations: parsed.cleanupRecommendations,
        usage: reply.usage,
    };
    await input.evidence.savePeriodSummary(input.owner, input.dream, record);
    log.info('dream.periodSummary', {
        operationId: input.operationId, period: input.period, periodKey, trigger: input.trigger,
        runs: recentRuns.length, topics: activeMemory.length, durationMs: Date.now() - started,
    });
    return record;
}
