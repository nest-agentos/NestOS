import type {ToolVFSContext} from '@nestos/tools/contracts';
import {assertCollectionPlan, type TwinCollectionPort} from './scanner-collector';
import {checkpointPort} from './collection-checkpoint';
import {collectionSessionId} from './collection-session';
import {saveScannerText, scannerInputReader} from './scanner-input';
import {bindScannerSession, scannerJob, authorizeScannerExchange, isTwinAnalysisSession} from './scanner-authority';
import {assertScannerPlan, type TwinScannerExecutionPort} from './scanner-executor';
import {meterSnapshot} from './metering';
import {readTwinView, recentPlanRuns} from './read-view';
import { userIdentity } from './identity';
import { extractionPrompt } from './extraction';
import { selectionPattern, selectionKinds, type TwinSelectionTarget, type TwinSelectionType } from './selection';
import { createModuleLogger, randomUUID } from '@nestos/common';
import { knowledgeGraph, type TwinEntityAlias } from './graph';
import { TwinSourceIndex } from './source-index';
import { scanRules, ruleLines, matchesLine, matchesRules, type TwinScanRuleInput, type TwinScanRules } from './scan-rules';
import type { IFileSystem } from '@nestos/vfs-core';
import { sha256HexSync, type ContextPlan } from '@nestos/llm-context';
import type { KernelAdaptersRuntimeOptions } from '@nestos/kernel-adapters';
import { TwinAnalysis } from './analysis';
import { TwinContext, type TwinUseRecord } from './context';
import { TWIN_KINDS } from './domain';
import type { TwinMemoryData, TwinSettings, TwinSourceSpec, TwinSourceData, TwinSourceReader, TwinAnalysisJob } from './domain';
import type { TwinExtractionPort } from './extraction';
import { TwinKnowledge, supported } from './knowledge';
import { write, TwinRecords, type TwinDataRecord } from './records';
import { SeqTwinStore } from './seq-twin-store';
import { TwinSources } from './sources';
import { TwinScans } from './scans';
import { TwinScanStore, retry } from './scan-store';
import { createScanGuard } from './scan-guard';
import {isStandaloneCollection, scanInput, type TwinScanPlanInput, type TwinScanPlan } from './scan-domain';

interface TwinServices { records: TwinRecords; sources: TwinSources; knowledge: TwinKnowledge; context: TwinContext; analysis: TwinAnalysis; scans: TwinScans; index: TwinSourceIndex; }
export interface TwinWorkspaceBinding {
    twinId: string;
    name?: string;
    kind?: 'personal' | 'organization';
    readOnly?: boolean;
    fs?: IFileSystem;
    ownerId: string;
    /** Host-owned reads must validate the resource and current authorization on every call. */
    readManagedArtifact?(target: string): Promise<import('./domain').TwinSourceContent>;
    /** Trusted host may bind a durable job before any scanner call is submitted. */
    prepareJob?(job: TwinAnalysisJob): Promise<void>;
    /** Trusted host checks membership and authority; never supplied by model output or RPC payloads. */
    authorize(access?: 'read' | 'write'): Promise<void>;
}
export interface DigitalTwinDependencies {
    openCollectionProject?(id: string): Promise<{fs: IFileSystem; dispose(): Promise<void>; authorize(): Promise<void>}>;
    workspace?: TwinWorkspaceBinding;
    fs: IFileSystem; reader: TwinSourceReader; extractor: TwinExtractionPort;
    deleteSession(sessionId: string): Promise<void>;
    defaultConnection?(): Promise<string>;
    executionExists?(sessionId: string, taskId: string): Promise<boolean>;
    collectionSessionExists?(sessionId: string): Promise<boolean>;
    connectionFingerprint?(connectionId: string): Promise<string>;
    scanHost?: { kind: string; now?: () => number; leaseMs?: number };
}

interface WorkspaceCatalog<Service> {
    list(): Promise<import('@nestos/app-contracts').TwinWorkspaceView[]>;
    open(id: string): Promise<Service>;
}

interface CollectionFileBinding {
    fs: IFileSystem;
    executor: import('@nestos/app-contracts').TwinCollectionExecutor;
    authorize(): Promise<void>;
    projectRoot?: string;
    restoreOperationId?: string;
}

type CollectionFiles = (binding: CollectionFileBinding) => {cwd: string; release(): Promise<void>; vfs: ToolVFSContext};

/** Host-bound workspace service. No authority is inferred from source text or model output. */
export class DigitalTwinService {
    private workspaceCatalog?: WorkspaceCatalog<this>;
    setWorkspaceCatalog(catalog: WorkspaceCatalog<this>): void {this.workspaceCatalog = catalog;}
    async workspaceView() {
        await this.authorizeWorkspace('read');
        return {id: this.workspace?.twinId ?? 'personal', name: this.workspace?.name ?? this.workspace?.twinId ?? 'Personal',
            kind: this.workspace?.kind ?? 'personal', readOnly: this.workspace?.readOnly === true};
    }
    async workspaces() {return this.workspaceCatalog ? this.workspaceCatalog.list() : [await this.workspaceView()];}
    async openWorkspace(id: string): Promise<this> {
        if (this.workspaceCatalog) return this.workspaceCatalog.open(id);
        if (id !== (this.workspace?.twinId ?? 'personal')) throw new Error('TWIN_WORKSPACE_ACCESS_DENIED');
        await this.authorizeWorkspace('read'); return this;
    }
    async ownsExecution(sessionId: string): Promise<boolean> {
        if (!await this.initialized()) return false;
        const records = this.opening ? (await this.opening).records : new TwinRecords(await SeqTwinStore.open(this.deps.fs,
            this.workspace?.twinId ?? 'personal', this.workspace?.ownerId ?? 'admin'));
        if (isTwinAnalysisSession(sessionId)) {
            const job = await records.get<TwinAnalysisJob>('job', sessionId.slice('twin-analysis-'.length));
            return job?.data.sessionId === sessionId;
        }
        if (await records.get('checkpoint', 'collection-binding:' + sessionId)) return true;
        if (sessionId.startsWith('twin-collection-')) return !!await records.get('scan-run', sessionId.slice('twin-collection-'.length));
        return !!await scannerJob(records, sessionId);
    }
    protected async bindCollectionFiles(sessionId: string, bind: CollectionFiles) {
        if (!await this.initialized()) return;
        const {records, scans} = await this.services('read');
        const bound = await records.get<{runId: string}>('checkpoint', 'collection-binding:' + sessionId);
        if (!bound) return;
        const run = await records.get<import('./scan-domain').TwinScanRun>('scan-run', bound.data.runId);
        if (!run?.data.collection?.destination && !run?.data.collection?.projectId) return;
        await this.authorizeCollection(run.id);
        if (run.data.collection.projectId) {
            const project = await this.deps.openCollectionProject?.(run.data.collection.projectId);
            if (!project) throw new Error('TWIN_COLLECTION_PROJECT_UNAVAILABLE');
            try {
                await project.authorize();
                const context = bind({fs: project.fs, executor: run.data.collection, projectRoot: '/',
                    authorize: async () => {await this.authorizeCollection(run.id); await project.authorize();}});
                return {...context, release: async () => {try {await context.release();} finally {await project.dispose();}}};
            } catch (error) {await project.dispose(); throw error;}
        }
        const values = run.data.collection.values;
        const restoreOperationId = isStandaloneCollection(run.id, run.data) && values?.mode === 'links' && values.replaceExisting === true ? run.id : undefined;
        const authorize = () => this.authorizeCollection(run.id);
        const context = bind({fs: this.deps.fs, executor: run.data.collection, restoreOperationId, authorize});
        if (run.data.collection.target.kind === 'tool') Object.assign(context.vfs, checkpointPort(
            scans.store, run.id, run.data.planId, run.data.planRevision, authorize, () => this.notify()));
        return context;
    }
    private sourceConnections?: import('@nestos/app-contracts/services').ToolConnections;
    setSourceConnections(port?: import('@nestos/app-contracts/services').ToolConnections): void {this.sourceConnections = port;}
    async listSourceConnections() {
        await this.authorizeWorkspace('read');
        return this.sourceConnections?.snapshot() ?? {types: [], connections: []};
    }
    async saveSourceConnection(input: import('@nestos/app-contracts/services').ToolConnectionInput): Promise<void> {
        await this.authorizeWorkspace();
        if (!this.sourceConnections) throw new Error('TWIN_CONNECTION_CONFIGURATION_UNAVAILABLE');
        await this.sourceConnections.save(input); this.notify();
    }
    async removeSourceConnection(id: string): Promise<void> {
        await this.authorizeWorkspace();
        if (!this.sourceConnections) throw new Error('TWIN_CONNECTION_CONFIGURATION_UNAVAILABLE');
        await this.sourceConnections.remove(id); this.notify();
    }
    async collectionTools() {await this.authorizeWorkspace('read'); return this.collector?.tools?.() ?? [];}
    async collectOnce(input: {operationId: string; name: string; collection: import('@nestos/app-contracts').TwinCollectionExecutor}): Promise<string> {
        await this.authorizeWorkspace();
        if (input?.collection?.target?.kind !== 'tool' || input.collection.projectId) throw new Error('TWIN_COLLECTION_TARGET_INVALID');
        const started = Date.now(), log = createModuleLogger('twin-scanner');
        try {
            const {scans} = await this.services();
            const runId = await scans.plans.enqueueStandalone(input, () => {
                if (!this.collector?.validate) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
                this.collector.validate(input.collection);
            });
            log.info('twin.collection.once', {operationId: input.operationId, stage: 'queue', result: 'success', runId, durationMs: Date.now() - started});
            this.notify(); void this.scanOnce().catch(() => {}); return runId;
        } catch (error) {
            const code = error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message) ? error.message : 'TWIN_COLLECTION_QUEUE_FAILED';
            const operationId = typeof input.operationId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(input.operationId) ? input.operationId : undefined;
            log.warn('twin.collection.once', {operationId, stage: 'queue', result: 'failure', code, durationMs: Date.now() - started}); throw error;
        }
    }
    async triggerScanPlan(id: string, eventId: string, beforeQueue?: (runId: string) => Promise<void>): Promise<string> {
        const started = Date.now(), operationId = randomUUID(), log = createModuleLogger('twin-scanner');
        try {
            const services = await this.services(), runId = await services.scans.trigger(id, eventId, beforeQueue);
            log.info('twin.event.queue', {operationId, stage: 'queue', result: 'success', runId, durationMs: Date.now() - started});
            this.notify(); return runId;
        } catch (error) {
            const code = error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message) ? error.message : 'TWIN_EVENT_REJECTED';
            log.warn('twin.event.queue', {operationId, stage: 'queue', result: 'failure', code, durationMs: Date.now() - started}); throw error;
        }
    }
    private collector?: TwinCollectionPort;
    setCollector(port: TwinCollectionPort): void {this.collector = port;}
    private scannerExecution?: TwinScannerExecutionPort;
    setScannerExecution(port: TwinScannerExecutionPort): void { this.scannerExecution = port; }
    async scannerTargets() {
        await this.authorizeWorkspace('read');
        return this.scannerExecution ? (await this.scannerExecution.catalog()).entries : [];
    }
    /** Host-only idempotent construction of a single-source published scanner. */
    async ensureBoundScanner(input: {sourceId: string; planId: string; spec: TwinSourceSpec; executor: import('@nestos/app-contracts').TwinScannerExecutor;
        name: string; kinds: import('./domain').TwinMemoryKind[]; maxOutputTokens: number; runTokenLimit: number}) {
        const services = await this.services(), settings = (await services.records.get<TwinSettings>('settings', 'pot'))!.data;
        if (!settings.connectionId) throw new Error('TWIN_CONNECTION_REQUIRED');
        if (!this.scannerExecution) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
        await this.scannerExecution.validate(input.executor);
        const sourceId = await services.sources.ensure(input.sourceId, input.spec, settings.connectionId);
        const plan = await services.scans.plans.ensure(input.planId, {name: input.name, sourceIds: [sourceId], connectionId: settings.connectionId,
            executor: input.executor, maxOutputTokens: input.maxOutputTokens, runTokenLimit: input.runTokenLimit, kinds: input.kinds,
            mode: 'analyze', trigger: 'event', intervalMinutes: 30, tokenLimit: settings.tokenLimit, enabled: true, autoConfirm: false});
        this.notify(); return {sourceId, planId: plan.id, planRevision: plan.revision};
    }
    async saveDreamScannerSnapshot(text: string): Promise<string> {
        return saveScannerText((await this.services()).records, text);
    }
    async scannerExchangeCount(job: TwinAnalysisJob): Promise<number> {
        const records = (await this.services()).records;
        return (await records.get<{attempts: string[]}>('checkpoint', 'scanner-envelope:' + job.sessionId))?.data.attempts.length ?? 0;
    }
    async bindScanner(job: TwinAnalysisJob, sessionId: string): Promise<void> {
        const services = await this.services();
        await services.analysis.authorize(job.sessionId, job.connectionId);
        await bindScannerSession(services.records, job, sessionId);
    }
    async authorizeScannerCall(plan: import('@nestos/durable-kernel').TaskCallPlan, owner: {sessionId: string}, phase: string): Promise<void> {
        if (phase !== 'execute' || !await this.initialized()) return;
        const services = await this.services('read'), job = await scannerJob(services.records, owner.sessionId);
        const collection = await services.records.get<{runId: string}>('checkpoint', 'collection-binding:' + owner.sessionId);
        const runId = collection?.data.runId ?? (owner.sessionId.startsWith('twin-collection-') ? owner.sessionId.slice('twin-collection-'.length) : undefined);
        if (runId) {
            await this.authorizeCollection(runId);
            if (owner.sessionId !== 'twin-collection-' + runId) throw new Error('TWIN_COLLECTION_STATIC_TOOLS_REQUIRED');
            const run = await services.records.get<import('./scan-domain').TwinScanRun>('scan-run', runId);
            assertCollectionPlan(plan.task, run!.data.collection); return;
        }
        if (!job) return;
        await this.authorizeWorkspace();
        if (owner.sessionId !== job.data.sessionId) throw new Error('TWIN_SCANNER_NESTED_CALL_UNSUPPORTED');
        assertScannerPlan(plan.task);
        await services.analysis.authorize(job.data.sessionId, job.data.connectionId);
        await bindScannerSession(services.records, job.data, plan.targetSessionId);
    }
    readonly authorizeTool: NonNullable<KernelAdaptersRuntimeOptions['authorizeTool']> = async (request, context) => {
        if (!await this.initialized()) return;
        const {records} = await this.services('read');
        const bound = await records.get<{runId: string}>('checkpoint', 'collection-binding:' + context.sessionId);
        const runId = bound?.data.runId ?? (context.sessionId.startsWith('twin-collection-') ? context.sessionId.slice('twin-collection-'.length) : undefined);
        if (!runId) return;
        await this.authorizeCollection(runId);
        const run = (await records.get<import('./scan-domain').TwinScanRun>('scan-run', runId))!.data;
        if (run.collection?.target.kind === 'tool') {
            this.collector?.validate?.(run.collection);
            assertCollectionPlan({program: {kind: 'kernel-adapters.tool'}, input: request}, run.collection);
        }
    };
    private async authorizeCollection(runId: string): Promise<void> {
        await this.authorizeWorkspace();
        const {records, scans} = await this.services('read');
        const run = await records.get<import('./scan-domain').TwinScanRun>('scan-run', runId);
        if (!run?.data.collection || run.data.state !== 'running') throw new Error('TWIN_SCAN_PLAN_STALE');
        if (!isStandaloneCollection(runId, run.data)) {
            const plan = await records.get<TwinScanPlan>('scan-plan', run.data.planId);
            if (!plan?.data.enabled || plan.revision !== run.data.planRevision) throw new Error('TWIN_SCAN_PLAN_STALE');
        }
        await scans.store.fence(run.data.fence);
    }
    private opening?: Promise<TwinServices>;
    private initializationStage = 'idle';
    diagnostics() { return { initialization: this.initializationStage }; }
    private listeners = new Set<() => void>();
    private scanTimer?: ReturnType<typeof setInterval>;
    private disposed = false;
    private readonly workspace?: TwinWorkspaceBinding;
    constructor(private readonly deps: DigitalTwinDependencies) {
        if (deps.workspace && (!/^[a-zA-Z0-9_-]{1,128}$/.test(deps.workspace.twinId)
            || !deps.workspace.ownerId?.trim() || typeof deps.workspace.authorize !== 'function')) throw new Error('TWIN_WORKSPACE_INVALID');
        this.workspace = deps.workspace ? {...deps.workspace} : undefined;
    }
    onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    private notify() { for (const listener of this.listeners) listener(); }
    start(): void {
        if (this.scanTimer || this.disposed) return;
        this.scanTimer = setInterval(() => { void this.scanOnce().catch(() => {}); }, 15000);
        void this.scanOnce().catch(() => {});
    }
    async scanOnce(): Promise<void> {
        if (this.disposed) return;
        await this.initialized();
        if (this.disposed) return;
        const services = await this.services();
        if (!this.disposed) { await this.resolveDefaultModel(services); await services.scans.pump(); }
    }
    async quiesce(): Promise<void> {
        this.disposed = true; clearInterval(this.scanTimer); this.scanTimer = undefined;
        if (this.opening) await (await this.opening).scans.quiesce();
    }
    async dispose(): Promise<void> {
        this.disposed = true; clearInterval(this.scanTimer); this.scanTimer = undefined;
        if (this.opening) await (await this.opening).scans.dispose();
        this.listeners.clear();
    }

    async activitySummary(): Promise<import('@nestos/app-contracts/services').TwinActivitySummary> {
        const workspace = await this.workspaceView();
        if (!await this.initialized()) return {workspace, plans: [], runs: []};
        const records = (await this.services('read')).records;
        const plans = await records.list<TwinScanPlan>('scan-plan'), runs = await recentPlanRuns(records, plans.map(plan => plan.id));
        const latest = new Map<string, typeof runs[number]>();
        for (const run of runs) if (run.data.createdAt > (latest.get(run.data.planId)?.data.createdAt ?? -1)) latest.set(run.data.planId, run);
        return {workspace, plans: plans.map(plan => ({id: plan.id, name: plan.data.name})),
            runs: [...latest.values()].map(run => ({id: run.id, planId: run.data.planId, name: run.data.name, state: run.data.state,
                at: run.data.finishedAt || run.data.startedAt || run.data.createdAt}))};
    }
    async readView(request: import('@nestos/app-contracts/services').TwinViewRequest) {
        const services = await this.services('read');
        const workspace = await this.workspaceView();
        const [view, workspaces] = await Promise.all([
            readTwinView(services.records, services.scans, workspace, request),
            request?.includeWorkspaces === true ? this.workspaceCatalog?.list() ?? [workspace] : undefined,
        ]);
        const run = request.runId ? view.scans.runs.find(row => row.id === request.runId) : undefined;
        if (run?.data.collection) {
            const sessionId = collectionSessionId(run.id);
            if (await this.deps.collectionSessionExists?.(sessionId)) run.data.collectionSessionId = sessionId;
        }
        return workspaces ? {...view, workspaces} : view;
    }

    /** Internal Dream verification reads the selected plan and source, without activating sessions. */
    async dreamScanEvidence(operationId: string, planId: string, sourceId: string, runId?: string) {
        const started = Date.now(), safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(operationId) ? operationId : 'invalid';
        try {
            if (safeId === 'invalid') throw new Error('TWIN_INVALID_OPERATION');
            const services = await this.services('read'), records = services.records;
            const [workspace, plan, source, run] = await Promise.all([this.workspaceView(), records.get<TwinScanPlan>('scan-plan', planId),
                records.get<TwinSourceData>('source', sourceId), runId ? records.get<import('./scan-domain').TwinScanRun>('scan-run', runId) : null]);
            const [jobs, memories] = runId ? await Promise.all([records.list<TwinAnalysisJob>('job'), records.list<TwinMemoryData>('memory')]) : [[], []];
            const result = {workspace, plan, source, run, jobs: jobs.filter(job => job.data.scanScope?.runId === runId),
                memories: memories.filter(memory => memory.data.scanRunId === runId).map(memory => ({...memory, supported: supported(memory.data, source)}))};
            console.info('[DigitalTwin]', {operation: 'twin.dream.evidence', operationId: safeId, stage: 'read', result: 'success',
                jobsScanned: jobs.length, memoriesScanned: memories.length, durationMs: Date.now() - started});
            return result;
        } catch (error) {
            const code = error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message) ? error.message : 'TWIN_DREAM_EVIDENCE_FAILED';
            console.warn('[DigitalTwin]', {operation: 'twin.dream.evidence', operationId: safeId, stage: 'read', result: 'failure', code, durationMs: Date.now() - started});
            throw error;
        }
    }

    async snapshot(progress: (stage: string) => void = () => {}) {
        const read = <T>(stage: string, action: () => Promise<T>) => { progress(stage); return action(); };
        const services = await read('services.initialize', () => this.services('read'));
        const sources = await read('records.source', () => services.records.list<TwinSourceData>('source'));
        const byId = new Map(sources.map(source => [source.id, source]));
        const memories = (await read('records.memory', () => services.records.list<TwinMemoryData>('memory'))).map(memory => ({ ...memory,
            retained: Boolean(byId.get(memory.data.sourceId)?.data.retained), supported: supported(memory.data, byId.get(memory.data.sourceId) ?? null) }));
        const aliases = new Map((await read('records.entity', () => services.records.list<TwinEntityAlias>('entity'))).map(alias => [alias.id, alias.data]));
        const jobs = await read('records.job', () => services.records.list<TwinAnalysisJob>('job'));
        const identity = (await services.records.get<TwinSettings>('settings', 'pot'))!.data;
        return { workspace: await this.workspaceView(), metering: await meterSnapshot(services.records), prompt: extractionPrompt(identity), graph: knowledgeGraph(memories, aliases), cleanupError: jobs.find(job => job.data.cleanupError)?.data.cleanupError ?? '',
            pendingCleanup: await read('records.pendingCleanup', () => services.records.store.pendingCleanup()),
            sources: sources.map(source => ({ ...source, observedAt: services.sources.observedAt(source.id) ?? source.data.checkedAt })), memories,
            settings: (await read('records.settings', () => services.records.get<TwinSettings>('settings', 'pot')))!,
            jobs,
            uses: await read('records.usage', () => services.records.list<TwinUseRecord>('usage')),
            sessions: await read('sessions.list', () => this.deps.reader.sessions()),
            scans: await read('scans.snapshot', () => services.scans.snapshot()) };
    }

    async mergePeople(from: string, to: string): Promise<void> {
        const records = (await this.services()).records;
        const lock = await records.get('checkpoint', 'entity-merge');
        const graph = (await this.snapshot()).graph;
        if (from === to || [from, to].some(id => !graph.nodes.some(node => node.id === id && node.kind === 'person' && !node.aliases.includes('self')))) throw new Error('TWIN_INVALID_ENTITY_MERGE');
        const current = await records.get<TwinEntityAlias>('entity', from);
        await records.store.commit({ operationId: randomUUID(), expectedForgetEpoch: (await records.store.inspect()).forgetEpoch, writes: [
            write('entity', from, { targetId: to }, current?.revision ?? null),
            write('checkpoint', 'entity-merge', { updatedAt: Date.now() }, lock?.revision ?? null),
        ] }); this.notify();
    }

    async previewSource(spec: TwinSourceSpec) { return (await this.services('read')).sources.preview(spec); }
    async addSource(spec: TwinSourceSpec, connectionId: string) {
        const id = await (await this.services()).sources.add(spec, connectionId); this.notify(); return id;
    }
    async setSourceEnabled(id: string, revision: string, enabled: boolean) {
        const services = await this.services();
        await services.sources.setEnabled(id, revision, enabled); this.notify();
        if (!enabled) for (const job of await services.records.list<TwinAnalysisJob>('job')) {
            if (job.data.sourceId === id && ['queued', 'running'].includes(job.data.state)) await services.analysis.cancel(job.id);
        }
        this.notify();
    }
    async removeSource(id: string, revision: string) {
        const services = await this.services();
        await services.knowledge.removeSource(id, revision); this.notify();
        for (const job of await services.records.list<TwinAnalysisJob>('job')) {
            if (job.data.sourceId === id && ['queued', 'running'].includes(job.data.state)) await services.analysis.cancel(job.id);
        }
        this.notify();
    }
    async analyze(id: string) {
        const scans = (await this.services()).scans;
        const run = scans.analyzeSource(id); this.notify();
        try { await run; } finally { this.notify(); }
    }
    async cancelAnalysis(id: string) { await (await this.services()).analysis.cancel(id); this.notify(); }
    async selectionInfo(target: TwinSelectionTarget) {
        const pattern = selectionPattern(target), snapshot = await this.snapshot();
        const sources = snapshot.sources.filter(source => matchesLine(source.data.resource ?? { ...source.data, projectId: '' }, pattern));
        const ids = new Set(sources.map(source => source.id));
        const plan = snapshot.scans.plans.find(plan => plan.data.rules?.selection && plan.data.rules.include[0] === pattern);
        const resource = sources[0]?.data.resource ?? { ...target, projectId: '', path: target.target };
        const ignored = (snapshot.settings.data.globalExclude ?? []).some(line => line === pattern || matchesLine(resource, line));
        const included = !ignored && (Boolean(plan?.data.enabled) || sources.some(source => source.data.enabled)
            || snapshot.scans.plans.some(plan => plan.data.enabled && plan.data.mode !== 'collect' && plan.data.rules && matchesRules(resource, plan.data.rules)));
        return { sources, plan, included, memories: snapshot.memories.filter(memory => ids.has(memory.data.sourceId) || ids.has(memory.data.originSourceId ?? '')),
            runs: snapshot.scans.runs.filter(run => run.data.planId === plan?.id || run.data.sourceIds.some(id => ids.has(id))),
            jobs: snapshot.jobs.filter(job => ids.has(job.data.sourceId)), settings: snapshot.settings,
            nextScanAt: snapshot.scans.schedules.find(schedule => schedule.planId === plan?.id)?.nextAt ?? 0,
            ignored, worker: snapshot.scans.worker,
            discoveryErrors: snapshot.scans.discovery.errors };
    }
    async selectSource(target: TwinSelectionTarget, type: TwinSelectionType): Promise<void> {
        const services = await this.services(), pattern = selectionPattern(target), info = await this.selectionInfo(target);
        await services.scans.save(info.plan?.id ?? null, info.plan?.revision ?? null, { name: target.label.slice(0, 200) || target.kind,
            rules: { include: [pattern], exclude: [], selection: true }, kinds: selectionKinds(type), sourceIds: [], connectionId: '',
            mode: 'analyze', trigger: 'interval', intervalMinutes: 30, tokenLimit: 0, enabled: true, autoConfirm: true }, false);
        await this.setSelectionIgnored(pattern, false);
        this.notify(); void this.scanOnce().then(() => this.scanOnce()).catch(() => {});
    }
    async removeSelection(target: TwinSelectionTarget): Promise<void> {
        const services = await this.services(), pattern = selectionPattern(target);
        await this.setSelectionIgnored(pattern, true);
        const info = await this.selectionInfo(target);
        if (info.plan?.data.enabled) await services.scans.enable(info.plan.id, info.plan.revision, false, false);
        for (const source of info.sources) {
            for (const job of info.jobs.filter(job => job.data.sourceId === source.id && ['queued', 'running'].includes(job.data.state))) await services.analysis.cancel(job.id);
            const current = await services.records.get<TwinSourceData>('source', source.id);
            if (current) await services.knowledge.removeSource(current.id, current.revision, true);
        }
        await services.knowledge.forgetMany(info.memories.filter(memory => memory.data.originSourceId).map(memory => memory.id));
        this.notify();
    }
    private async setSelectionIgnored(pattern: string, ignored: boolean): Promise<void> {
        const { records } = await this.services();
        await retry(async () => {
            const settings = (await records.get<TwinSettings>('settings', 'pot'))!;
            const excludes = (settings.data.globalExclude ?? []).filter(line => line !== pattern);
            await records.save('settings', 'pot', { ...settings.data,
                globalExclude: ruleLines(ignored ? [...excludes, pattern] : excludes) }, settings.revision);
        });
    }
    async previewScanRule(rules: TwinScanRules) { return (await this.services('read')).index.preview(scanRules(rules)); }
    async saveScanRule(id: string | null, revision: string | null, input: TwinScanRuleInput) {
        const rules = input.input ? {include: [], exclude: []} : scanRules(input);
        if (input.collection && input.input) throw new Error('TWIN_COLLECTION_SCOPE_REQUIRED');
        if (input.collection) {
            if (!this.collector) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
            if (input.collection.target.kind === 'tool') this.collector.validate?.(input.collection);
            else {if (!this.scannerExecution) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE'); await this.scannerExecution.validate(input.collection as import('@nestos/app-contracts').TwinScannerExecutor);}
        }
        if (input.executor) {
            if (!this.scannerExecution) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
            await this.scannerExecution.validate(input.executor);
        }
        const services = await this.services();
        const previous = id ? await services.records.get<TwinScanPlan>('scan-plan', id) : null;
        if (input.input) return this.saveInputScanner(id, revision, input);
        if (previous?.data.rules?.selection && JSON.stringify(previous.data.rules.include) === JSON.stringify(rules.include)) rules.selection = true;
        return this.saveScanPlan(id, revision, { name: input.name, focus: input.focus, executor: input.executor, collection: input.collection, maxOutputTokens: input.maxOutputTokens, rules, sourceIds: [], connectionId: '',
            kinds: input.kinds ?? [...TWIN_KINDS], mode: input.mode ?? 'analyze', trigger: input.trigger ?? previous?.data.trigger ?? 'interval', anchorMinuteUtc: input.anchorMinuteUtc, intervalMinutes: input.intervalMinutes,
            runTokenLimit: input.runTokenLimit === null ? undefined : input.runTokenLimit ?? previous?.data.runTokenLimit,
            tokenLimit: 0, enabled: input.enabled, autoConfirm: input.autoConfirm ?? previous?.data.autoConfirm ?? true });
    }
    private async saveInputScanner(id: string | null, revision: string | null, input: TwinScanRuleInput): Promise<string> {
        const services = await this.services(), settings = (await services.records.get<TwinSettings>('settings', 'pot'))!.data;
        if (!settings.connectionId) throw new Error('TWIN_CONNECTION_REQUIRED');
        const previous = id ? await services.records.get<TwinScanPlan>('scan-plan', id) : null;
        if ((id && !previous) || (previous?.revision ?? null) !== revision) throw new Error('TWIN_REVIEW_CONFLICT');
        const normalized = scanInput({name: input.name, focus: input.focus, sourceIds: ['pending'], connectionId: settings.connectionId,
            kinds: input.kinds ?? [...TWIN_KINDS], mode: 'analyze', trigger: input.trigger ?? 'manual', anchorMinuteUtc: input.anchorMinuteUtc, intervalMinutes: input.intervalMinutes,
            tokenLimit: settings.tokenLimit, enabled: input.enabled, autoConfirm: input.autoConfirm ?? false,
            maxOutputTokens: input.maxOutputTokens, runTokenLimit: input.runTokenLimit ?? undefined, executor: input.executor});
        const material = input.input!;
        const target = material.kind === 'text' ? await saveScannerText(services.records, material.text)
            : material.kind === 'file' && typeof material.path === 'string' && material.path.trim() ? material.path : '';
        if (!target) throw new Error('TWIN_SCANNER_INPUT_INVALID');
        const existing = (await services.records.list<TwinSourceData>('source')).find(source => source.data.target === target
            && source.data.connectionId === settings.connectionId && source.data.enabled);
        const sourceId = existing?.id ?? await services.sources.add({kind: 'file', target, label: input.name}, settings.connectionId);
        return this.saveScanPlan(id, revision, {...normalized, sourceIds: [sourceId]});
    }
    async saveScanPlan(id: string | null, revision: string | null, input: TwinScanPlanInput) {
        await this.authorizeWorkspace();
        if (input.collection?.target.kind === 'tool') {
            if (!this.collector?.validate) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
            this.collector.validate(input.collection);
        }
        if (input.collection?.projectId) {
            const project = await this.deps.openCollectionProject?.(input.collection.projectId);
            if (!project) throw new Error('TWIN_COLLECTION_PROJECT_UNAVAILABLE');
            try {await project.authorize();} finally {await project.dispose();}
        }
        const result = await (await this.services()).scans.save(id, revision, input);
        if (this.scanTimer) void this.scanOnce().catch(() => {});
        return result;
    }
    async setScanPlanEnabled(id: string, revision: string, enabled: boolean) {
        await (await this.services()).scans.enable(id, revision, enabled);
    }
    async removeScanPlan(id: string, revision: string) { await (await this.services()).scans.remove(id, revision); }
    async runScanPlan(id: string): Promise<string> {
        const runId = await (await this.services()).scans.enqueue(id);
        void this.scanOnce().catch(() => {}); return runId;
    }
    async waitScanRun(id: string) { await (await this.services()).scans.wait(id); }
    async cancelScanRun(id: string) { await (await this.services()).scans.cancel(id); }
    async addMemory(input: Partial<TwinMemoryData>) {
        if (input.executionRefs?.length) throw new Error('TWIN_INVALID_GOAL_REFERENCE');
        const id = await (await this.services()).knowledge.manual(input); this.notify(); return id;
    }
    async review(id: string, revision: string, action: 'confirm' | 'reject' | 'dispute' | 'correct', patch?: Partial<TwinMemoryData>) {
        const services = await this.services(); await services.sources.reconcile();
        await services.knowledge.review(id, revision, action, patch); this.notify();
    }
    async linkExecution(id: string, revision: string, reference: { sessionId: string; taskId: string }): Promise<void> {
        const services = await this.services(), memory = await services.records.get<TwinMemoryData>('memory', id);
        if (!memory || memory.revision !== revision || memory.data.state !== 'active'
            || !['goal', 'commitment'].includes(memory.data.kind)) throw new Error('TWIN_INVALID_GOAL_REFERENCE');
        if (!reference || typeof reference.sessionId !== 'string' || typeof reference.taskId !== 'string') throw new Error('TWIN_INVALID_GOAL_REFERENCE');
        if (!(await this.deps.reader.sessions()).some(session => session.id === reference.sessionId)
            || !await this.deps.executionExists?.(reference.sessionId, reference.taskId)) throw new Error('TWIN_INVALID_GOAL_REFERENCE');
        const executionRefs = [...memory.data.executionRefs.filter(ref => ref.taskId !== reference.taskId || ref.sessionId !== reference.sessionId), reference];
        if (executionRefs.length > 20) throw new Error('TWIN_REFERENCE_LIMIT');
        await services.records.save('memory', id, { ...memory.data, executionRefs }, revision); this.notify();
    }
    async suppress(id: string, revision: string) { await (await this.services()).knowledge.suppress(id, revision); this.notify(); }
    forgetPreview(id: string) { return this.affectedSessions([id]); }
    private async affectedSessions(ids: string[]) {
        const uses = await (await this.services()).records.list<TwinUseRecord>('usage');
        const selected = new Set(ids);
        const sessions = new Set((await this.deps.reader.sessions()).map(session => session.id));
        return [...new Set(uses.filter(use => use.data.memoryRefs.some(ref => selected.has(ref.id)))
            .map(use => use.data.sessionId))].filter(session => sessions.has(session));
    }
    async forgetScopePreview(scope: { subjectId?: string; project?: string }) {
        if ((scope.subjectId !== undefined && typeof scope.subjectId !== 'string')
            || (scope.project !== undefined && typeof scope.project !== 'string')
            || (!scope.subjectId && !scope.project) || (scope.subjectId && scope.project)) throw new Error('TWIN_INVALID_FORGET_SCOPE');
        const records = (await this.services()).records;
        const ids = (await records.list<TwinMemoryData>('memory')).filter(memory => scope.subjectId
            ? memory.data.subjectId === scope.subjectId : memory.data.project === scope.project).map(memory => memory.id);
        const sessions = await this.affectedSessions(ids);
        return { ids, sessions };
    }
    async forgetScope(scope: { subjectId?: string; project?: string }, deleteSessions: string[] = []) {
        const preview = await this.forgetScopePreview(scope);
        await (await this.services()).knowledge.forgetMany(preview.ids);
        for (const session of preview.sessions.filter(id => deleteSessions.includes(id))) await this.deps.deleteSession(session);
        this.notify();
        return { retainedSessions: await this.affectedSessions(preview.ids) };
    }
    async forget(id: string, deleteSessions: string[] = []) {
        await (await this.services()).knowledge.forget(id);
        const affected = await this.forgetPreview(id);
        for (const session of affected.filter(session => deleteSessions.includes(session))) await this.deps.deleteSession(session);
        this.notify();
        return { retainedSessions: await this.forgetPreview(id) };
    }
    async getSettings(): Promise<TwinDataRecord<TwinSettings>> {
        return (await (await this.services('read')).records.get<TwinSettings>('settings', 'pot'))!;
    }
    async configure(patch: Partial<Pick<TwinSettings, 'tokenLimit' | 'monthlyTokenLimit' | 'budgetUnlimited' | 'paused' | 'useEnabled' | 'connectionId' | 'globalExclude' | 'userName' | 'userAliases'>>, revision: string) {
        const records = (await this.services()).records, settings = (await records.get<TwinSettings>('settings', 'pot'))!;
        const data = { ...settings.data, ...Object.fromEntries(Object.entries(patch).filter(([key]) =>
            ['tokenLimit', 'monthlyTokenLimit', 'budgetUnlimited', 'paused', 'useEnabled', 'connectionId', 'globalExclude', 'userName', 'userAliases'].includes(key))) };
        Object.assign(data, userIdentity(data));
        if (typeof data.paused !== 'boolean' || typeof data.useEnabled !== 'boolean') throw new Error('TWIN_INVALID_SETTINGS');
        if (!Number.isSafeInteger(data.tokenLimit) || data.tokenLimit < 0) throw new Error('TWIN_INVALID_BUDGET');
        if (data.monthlyTokenLimit !== undefined && data.monthlyTokenLimit !== null && (!Number.isSafeInteger(data.monthlyTokenLimit) || data.monthlyTokenLimit < 0)) throw new Error('TWIN_INVALID_BUDGET');
        if (data.budgetUnlimited !== undefined && typeof data.budgetUnlimited !== 'boolean') throw new Error('TWIN_INVALID_BUDGET');
        if (patch.connectionId !== undefined && (typeof patch.connectionId !== 'string' || !patch.connectionId.trim())) throw new Error('TWIN_CONNECTION_REQUIRED');
        if (data.globalExclude !== undefined) data.globalExclude = ruleLines(data.globalExclude);
        const services = await this.services();
        if (patch.connectionId) await services.sources.fingerprint(patch.connectionId);
        await records.save('settings', 'pot', data, revision);
        if (patch.connectionId) await services.scans.refreshModels();
        await this.initializeRules(services.scans);
        await services.index.sync(); this.notify();
        if (this.scanTimer) void this.scanOnce().catch(() => {});
    }
    async retrieve(plan: ContextPlan, agentId: string, sessionId: string) {
        if (!await this.initialized()) return [];
        return (await this.services()).context.retrieve(plan, agentId, sessionId);
    }
    readonly authorizeLlm: NonNullable<KernelAdaptersRuntimeOptions['authorizeLlm']> = async (request, context) => {
        if (!await this.initialized()) return;
        const services = await this.services('read');
        if (context.sessionId.startsWith('twin-collection-') || await services.records.get('checkpoint', 'collection-binding:' + context.sessionId)) throw new Error('TWIN_COLLECTION_STATIC_TOOLS_REQUIRED');
        const scanner = await scannerJob(services.records, context.sessionId);
        if (scanner) {
            await this.authorizeWorkspace();
            request.request._label = `twin-private-${sha256HexSync(context.sessionId + ':' + context.effectId).slice(0, 40)}`;
            await services.analysis.authorize(scanner.data.sessionId, scanner.data.connectionId);
            await authorizeScannerExchange(services.records, scanner.data, request, context);
            return;
        }
        if (isTwinAnalysisSession(context.sessionId)) {
            request.request._label = `twin-private-${sha256HexSync(context.sessionId + ':' + context.effectId).slice(0, 40)}`;
            await services.analysis.authorize(context.sessionId, request.connectionId);
        }
        else await services.context.authorize(request, context);
    };

    readonly authorizeMedia: NonNullable<KernelAdaptersRuntimeOptions['authorizeMedia']> = async (request, context) => {
        if (await this.initialized() && await scannerJob((await this.services()).records, context.sessionId)) throw new Error('TWIN_SCANNER_EXECUTION_UNSUPPORTED');
        return this.authorizeLlm({ ...request, request: { model: request.request.model,
            messages: (request.request.operation === 'image.generate' ? [request.request.prompt]
                : [request.request.input, ...(request.request.instructions ? [request.request.instructions] : [])])
                .map(content => ({ role: 'user' as const, content })),
        } }, context);
    };

    private async resolveDefaultModel(services: TwinServices): Promise<void> {
        const settings = (await services.records.get<TwinSettings>('settings', 'pot'))!;
        if (settings.data.connectionId || !this.deps.defaultConnection) return;
        const connectionId = await this.deps.defaultConnection().catch(() => '');
        if (connectionId) await this.configure({ connectionId }, settings.revision);
    }

    private requireScanner(): TwinScannerExecutionPort {
        if (!this.scannerExecution) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
        return this.scannerExecution;
    }

    private async authorizeWorkspace(access: 'read' | 'write' = 'write'): Promise<void> {
        if (!this.workspace) return;
        if (access === 'write' && this.workspace.readOnly) throw new Error('TWIN_WORKSPACE_READ_ONLY');
        const started = Date.now();
        try { await this.workspace.authorize(access); }
        catch (error) {
            createModuleLogger('twin-workspace').warn('twin.workspace.authorize', {operationId: randomUUID(),
                stage: 'authorization', result: 'failure', code: 'TWIN_WORKSPACE_ACCESS_DENIED', durationMs: Date.now() - started});
            throw error;
        }
    }

    private async initialized(): Promise<boolean> {
        return Boolean(this.opening) || this.deps.fs.driver.exists(`/var/lib/digital-twin/${this.workspace?.twinId ?? 'personal'}/authority.seq`);
    }
    private async services(access: 'read' | 'write' = 'write'): Promise<TwinServices> {
        await this.authorizeWorkspace(access);
        if (!this.opening) {
            const opening = this.open().catch(error => {
                // A transient initialization failure must not poison later retries.
                if (this.opening === opening) this.opening = undefined;
                throw error;
            });
            this.opening = opening;
        }
        return this.opening;
    }
    private async open(): Promise<TwinServices> {
        this.initializationStage = 'storage.open';
        if (this.workspace?.readOnly) {
            const path = `/var/lib/digital-twin/${this.workspace.twinId}/authority.seq`;
            const raw = await this.deps.fs.meta.seq?.getEntry(path, 'twin');
            if (!raw || ![8, 9].includes(JSON.parse(raw).layoutVersion)) throw new Error('TWIN_WORKSPACE_NOT_INITIALIZED');
        }
        const records = new TwinRecords(await SeqTwinStore.open(this.deps.fs, this.workspace?.twinId ?? 'personal', this.workspace?.ownerId ?? 'admin', stage => { this.initializationStage = stage; }));
        this.initializationStage = 'settings.initialize';
        if (!await records.get('settings', 'pot')) {
            if (this.workspace?.readOnly) throw new Error('TWIN_WORKSPACE_NOT_INITIALIZED');
            await records.save('settings', 'pot', { tokenLimit: 100000, reservedTokens: 0,
                spentTokens: 0, paused: false, useEnabled: true, connectionId: await this.deps.defaultConnection?.().catch(() => '') ?? '', globalExclude: [] } satisfies TwinSettings, null).catch(async error => {
                if (!await records.get('settings', 'pot')) throw error;
            });
        }
        const settings = (await records.get<TwinSettings>('settings', 'pot'))!;
        if (settings.data.connectionId === undefined) await records.save('settings', 'pot', { ...settings.data,
            connectionId: await this.deps.defaultConnection?.().catch(() => '') ?? '', globalExclude: settings.data.globalExclude ?? [] }, settings.revision);
        const sources = new TwinSources(records, scannerInputReader(records, this.deps.reader), this.deps.connectionFingerprint ?? (async id => id));
        const index = new TwinSourceIndex(records, sources, () => !this.disposed);
        const scanStore = new TwinScanStore(records, this.deps.scanHost?.kind ?? 'local', this.deps.scanHost?.now, this.deps.scanHost?.leaseMs);
        const guard = createScanGuard(scanStore);
        const extraction: TwinExtractionPort = {
            run: (job, text, attached, progress, lifecycle) => job.executor
                ? this.requireScanner().run(job, text, attached, progress, lifecycle) : this.deps.extractor.run(job, text, attached, progress, lifecycle),
            cancel: job => job.executor ? this.requireScanner().cancel(job) : this.deps.extractor.cancel(job),
            cleanup: (job, active = () => true) => job.executor ? this.requireScanner().cleanup(job, async () => {
                if (!active()) return false;
                await this.authorizeWorkspace();
                return active();
            }) : this.deps.extractor.cleanup(job, active),
        };
        const analysis = new TwinAnalysis(records, sources, extraction, () => this.notify(), async (scope, charge) => {
            await this.authorizeWorkspace();
            return guard(scope, charge);
        }, this.workspace?.prepareJob);
        const knowledge = new TwinKnowledge(records);
        const scans = new TwinScans(scanStore, sources, analysis, () => this.notify(), index, async () => {
            await knowledge.recoverCleanup(() => !this.disposed); await analysis.recoverCleanup(() => !this.disposed);
        }, {
            collect: async (run, attached, signal) => {
                if (!run.data.collection || !this.collector) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
                await this.authorizeCollection(run.id);
                const progress = await this.collector.collect({runId: run.id, sessionId: collectionSessionId(run.id), executor: run.data.collection, signal}, attached, async sessionId => {
                    await this.authorizeCollection(run.id);
                    const old = await records.get<{runId: string}>('checkpoint', 'collection-binding:' + sessionId);
                    if (old) {if (old.data.runId !== run.id) throw new Error('TWIN_COLLECTION_BINDING_CHANGED'); return;}
                    await records.save('checkpoint', 'collection-binding:' + sessionId, {runId: run.id}, null);
                });
                await this.authorizeCollection(run.id);
                return progress;
            },
            cancel: async run => {if (this.collector) await this.collector.cancelCollection(collectionSessionId(run.id));},
            archive: async (run, active) => {
                if (!run.data.collection || !this.collector?.archiveCollection) return false;
                return this.collector.archiveCollection(collectionSessionId(run.id), run.data.collection.target.kind, run.data.finishedAt, async () => {
                    if (!await active()) return false;
                    await this.authorizeWorkspace();
                    return true;
                });
            },
        });
        this.initializationStage = 'scan-rules.initialize';
        await this.initializeRules(scans);
        this.initializationStage = 'ready';
        return { records, sources, index, knowledge, context: new TwinContext(records, sources),
            analysis, scans };
    }
    private async initializeRules(scans: TwinScans): Promise<void> {
        if (!this.workspace?.readOnly && this.workspace?.kind !== 'organization' && this.deps.reader.discover && this.deps.defaultConnection) await scans.plans.initializeDefault();
    }
}
