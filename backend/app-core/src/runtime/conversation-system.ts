import {SESSION_HANDOFF_TOOL_IDS} from '@nestos/app-contracts';
import {SESSION_ARTIFACT_TOOL_IDS} from '@nestos/app-contracts';
import {workspacePolicy} from '../session/deliveries';
import {releaseIds,sessionToolPolicy} from '../session/release';
import {KernelError, KernelErrorCode} from '@nestos/durable-kernel';
import {ToolPermissionDefaults} from '../configuration/tool-permissions';
import {registerSessionToolPermissions} from './session-tool-permissions';
import {agentProjectScopes} from '../configuration/agent-project-scope';
import {configuredToolCatalog} from '../kernel/tool-commands';
import {registerInputSourceExecution} from '../host/input-source-execution';
import {registerResourceReferences} from '../host/resource-references';
import {createTaskAssetReader} from './task-assets';
import {createTaskArtifactServices} from './task-artifact-services';
import {createDefaultHarnessConversationResolver} from '../projects/harness-default-conversation';
import {createContextBindingReader} from '../projects/harness-context-catalog';
import {createContextOptionsReader} from '../projects/harness-context-options';
import type {HarnessConnectionService} from '../projects/harness-connections';
import { createTransferSummarizer } from './transfer-summary';
import {registerInputAssets} from './input-assets';
import {validateCallAssets} from './call-asset-preflight';
import { createNestosDirectAgentPolicy } from '../presets/direct-agent-policy';
import { createFlowCapabilities } from './flow-capabilities';
import { initializeConversationSystem, ownsIndependentAgentExecution, type CommandBus, type FlowEngine, type SessionManager, type SessionRepository, type VFSAgentService } from '@nestos/llm-session';
import { resolveSessionSkillContext, resolveSessionSelectedSkills } from '@nestos/kernel-adapters';
import type { IFileSystem, IVFSManager } from '@nestos/vfs-core';
import type { HeadlessKernelRuntime } from './create-kernel-runtime';
import { withWorkspaceScopeCleanup } from './workspace-scope-cleanup';
import { t, createModuleLogger, traceBoot } from '@nestos/common';
import { registerFlowLibraryRecovery } from '../presets/restore-flows';
import {includeDreamMemory} from '../dream/conversation-memory';
import { isSuperadminToolId, type SuperadminService } from '../superadmin';
import {blackboardPolicy, SESSION_BLACKBOARD_TOOL_IDS} from '../presets/harness-tools';
import { FSError } from '@nestos/vfs-core';
import type {ManagedAgentDirectory} from '../configuration/managed-agent-directory';
import {assertManagedAgentSession, managedAgentName} from '../kanban/managed-agent-ownership';

export interface OwnedConversationView { sessionManager: SessionManager; commandBus: CommandBus; dispose(): Promise<void> }

export interface ConversationSystemOptions {
    projects?: import('@nestos/app-contracts/services').ProjectService;
    managedAgents?: ManagedAgentDirectory;
    independentCalls?: import('@nestos/llm-session').IndependentCallService;
    ensureFlowDependencies?(flowId: string): Promise<void>;
    releaseAvailable?(id:string):Promise<boolean>;
    canUseTool?(id: string): boolean;
    executionActivity?: import('@nestos/llm-session').SessionExecutionActivity;
    instructionQueueSessions?: import('@nestos/llm-session').InstructionQueueSessions;
    scheduleAgentInitialization?: (initialize: () => Promise<void>) => void | Promise<void>;
    scheduleInvocationRecovery?: (recover: () => Promise<void>) => void | Promise<void>;
    digitalTwin?: import('../digital-twin/service').DigitalTwinService;
    retrieveDreamMemory?(sessionId: string, limit: number, tokenBudget?: number): Promise<Array<{entryId: string; namespaceId: string; content: string; contentHash: string}>>;
    directAgentPolicy?: import('@nestos/llm-session/contracts').DirectAgentPolicy;
    agentResolution?: import('@nestos/llm-session').AgentResolutionPolicy;
    vfs: IVFSManager;
    promptHistoryFiles?: IFileSystem;
    /** Root view shared by Session-independent services; holds the Flow invocation marker. */
    systemFS: IFileSystem;
    agentService: VFSAgentService;
    sessionRepository: SessionRepository;
    flowEngine: FlowEngine;
    kernel: HeadlessKernelRuntime;
    executionConnections?: Pick<HarnessConnectionService, 'inspect'>;
    /**
     * Host-owned single-writer gate: true when this host may write the Session. A Session whose
     * lease is held by another host must stay read-only instead of racing its owner.
     */
    ensureWritable?(sessionId: string): Promise<boolean>;
    prepareSessionExecution?(sessionId: string): Promise<void>;
    /** Host-provided isolated workspace manager for Flow runs (absent → non-shared modes fail closed). */
    flowWorkspaceManager?: import('@nestos/llm-flow').FlowWorkspaceManager;
    superadmin?: () => SuperadminService | undefined;
}

async function isClosedManagedAgentScope(kernel: HeadlessKernelRuntime['kernel'], sessionId: string): Promise<boolean> {
    if ((await kernel.sessionStat(sessionId)).phase !== 'closed') return false;
    try {await kernel.inspectSession(sessionId); return true;}
    catch (error) {
        if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return false;
        throw error;
    }
}

/**
 * Assemble the conversation layer on top of a recovered Kernel: prompt history lives in
 * the VFS, the Kernel owns session context and tools, and the host only supplies the ports.
 * `resolveTools` narrows the advertised tools to the node's grants and marks external ones.
 */
export async function createConversationSystem(
    options: ConversationSystemOptions,
): Promise<{ sessionManager: SessionManager; commandBus: CommandBus; independentCalls?: import('@nestos/llm-session').IndependentCallService; dispose(): Promise<void> }> {
    const { vfs, agentService, sessionRepository, flowEngine, kernel, systemFS } = options;
    const capabilities = createFlowCapabilities(kernel);
    const scoped = new Set([...SESSION_BLACKBOARD_TOOL_IDS,...SESSION_ARTIFACT_TOOL_IDS,...SESSION_HANDOFF_TOOL_IDS,...releaseIds]);
    const permitted = (id: string) => !scoped.has(id) || options.canUseTool?.(id) !== false;
    const artifacts = createTaskArtifactServices(kernel.kernel, systemFS);
    const system = await initializeConversationSystem({
        executionActivity: options.executionActivity,
        independentCalls: options.independentCalls,
        independentTaskCallPolicy: async () => ({maxDepth: 8, timeoutMs: null}),
        scopedAgentName: options.managedAgents && ((agentId, sessionId) => managedAgentName(options.managedAgents!, systemFS, agentId, sessionId)),
        instructionQueueSessions: options.instructionQueueSessions,
        scheduleAgentInitialization: options.scheduleAgentInitialization,
        scheduleInvocationRecovery: options.scheduleInvocationRecovery,
        directAgentPolicy: options.directAgentPolicy ?? createNestosDirectAgentPolicy(),
        agentResolution: {...options.agentResolution, admitAgent: async (agentId, sessionId) => {
            const manifest = await sessionRepository.getManifest(sessionId), folder = manifest.folder;
            if (options.managedAgents) await assertManagedAgentSession(options.managedAgents, systemFS, agentId, manifest,
                caller => ownsIndependentAgentExecution(kernel.kernel, caller, sessionId, agentId),
                owner => isClosedManagedAgentScope(kernel.kernel, owner));
            const project = folder ? await options.projects?.forFolder(folder) : undefined;
            if (options.projects) await agentProjectScopes(vfs, options.projects).assert(agentId, project?.project.id, sessionId);
            await options.agentResolution?.admitAgent?.(agentId, sessionId);
        }},
        hostPorts: { translate: t, logger: createModuleLogger('llm-conversation'), traceBoot },
        loadArtifact: artifacts.loadArtifact,
        readContextBindings: createContextBindingReader(kernel.kernel),
        resolveHarnessConversation: createDefaultHarnessConversationResolver(kernel.kernel),
        readContextOptions: createContextOptionsReader({kernel: kernel.kernel, agents: agentService,
            sessions: sessionRepository, connections: options.executionConnections}),
        validateCallAssets: (_sessionId, value) => validateCallAssets(systemFS, value),
        agentService,
        summarizeContent: createTransferSummarizer(sessionRepository, agentService, kernel.llmService),
        sessionEngine: sessionRepository,
        promptHistoryFiles: options.promptHistoryFiles ?? await vfs.openFileSystem('/home/admin/.config/nestos/prompt-history'),
        kernel: kernel.kernel,
        flowStore: flowEngine,
        dagPlugins: kernel.dagPlugins,
        retrieveMemory: async (plan, agent, context) => {
            const ordinary = await kernel.memory.retrieve(plan, agent, context);
            const twin = await options.digitalTwin?.retrieve(plan, agent.id, context.sessionId) ?? [];
            return includeDreamMemory(ordinary, twin, context.policy, context.sessionId, options.retrieveDreamMemory, plan.tokenBudget);
        },
        memoryProvider: kernel.memory,
        workspaceManager: options.flowWorkspaceManager ? withWorkspaceScopeCleanup(options.flowWorkspaceManager, kernel, options.ensureWritable) : undefined,
        canWriteSession: options.ensureWritable,
        prepareSessionExecution: options.prepareSessionExecution,
        resolveSessionContext: (sessionId, userMessage) =>
            resolveSessionSkillContext(kernel.kernel, kernel.sessions, sessionId, userMessage),
        resolveManagedSessionContext: async sessionId => options.superadmin?.()?.conversationContext(sessionId),
        resolveSessionSkills: (sessionId, ids) => resolveSessionSelectedSkills(kernel.kernel, kernel.sessions, sessionId, ids),
        resolveTools: async (sessionId, ids) => {
            const admin = options.superadmin?.();
            const isSuperadmin = admin ? await admin.isSuperadminSession(sessionId) : false;
            if (!isSuperadmin && ids.some(isSuperadminToolId)) {
                throw Object.assign(new FSError('EACCES', 'Superadmin tools require a superadmin session'), { remoteCode: 'SUPERADMIN_SESSION_REQUIRED' });
            }
            if (isSuperadmin && admin) {
                const allowed = new Set(await admin.allowedToolIdsForSession(sessionId));
                const filtered = ids.filter(id => allowed.has(id) || id === 'WebSearch');
                for (const id of ids) {
                    if (isSuperadminToolId(id) && !allowed.has(id)) {
                        throw Object.assign(new FSError('EACCES', `Superadmin tool unauthorized: ${id}`), { remoteCode: 'SUPERADMIN_ACCESS_DENIED' });
                    }
                }
                return {...await capabilities.resolveTools(sessionId, filtered), ...await workspacePolicy(kernel.kernel,sessionRepository,sessionId,filtered,blackboardPolicy(filtered))};
            }
            if (!ids.every(permitted)) throw new FSError('EACCES', 'Session tool unauthorized');
            if (ids.some(id => releaseIds.includes(id)) && !await options.releaseAvailable?.(sessionId))
                throw new FSError('EACCES', 'Service project unauthorized');
            return {...await capabilities.resolveTools(sessionId, ids), ...await workspacePolicy(kernel.kernel,sessionRepository,sessionId,ids,sessionToolPolicy(ids)), sessionToolPermissions: !isSuperadmin};
        },
        resolveHarnessToolIds: async id => {
            const defaults = (await capabilities.resolveHarnessToolIds(id)).filter(permitted);
            const extra = releaseIds.filter(tool => permitted(tool) && kernel.toolCatalog.getToolMeta(tool)?.enabled);
            return extra.length && await options.releaseAvailable?.(id) ? [...defaults,...extra] : defaults;
        },
        resolveMCPToolIds: capabilities.resolveMCPToolIds,
    });
    const sourceExecutions = registerInputSourceExecution({commands: system.commandBus, fs: systemFS, kernel: kernel.kernel, repository: options.sessionRepository, projects: options.projects,
        prepare: options.prepareSessionExecution, writable: options.ensureWritable, tools: async () => configuredToolCatalog(kernel.toolCatalog, await options.agentService.getMCPServers())});
    const references = registerResourceReferences(system.commandBus, {vfs: options.vfs, projects: options.projects, repository: options.sessionRepository});
    const inputs = registerInputAssets(system.commandBus, systemFS, reference => createTaskAssetReader(() => kernel.kernel, systemFS)(reference, {...reference, operationId: 'preview', effectId: 'preview'}));
    const artifactCommands = artifacts.register(system.commandBus);
    const permissions = registerSessionToolPermissions({commands: system.commandBus, sessionId: () => system.sessionManager.id,
        defaults: new ToolPermissionDefaults(systemFS), kernel: kernel.kernel, writable: options.ensureWritable,
        toolSideEffect: id => kernel.toolCatalog.getToolMeta(id)?.sideEffect,
        tools: async () => configuredToolCatalog(kernel.toolCatalog, await agentService.getMCPServers())});
    const recovery = registerFlowLibraryRecovery(system.commandBus, options.ensureFlowDependencies);
    return { ...system, async dispose() { sourceExecutions.dispose(); references.dispose(); inputs.dispose(); artifactCommands.dispose(); permissions.dispose(); recovery.dispose(); await system.dispose(); } };
}
