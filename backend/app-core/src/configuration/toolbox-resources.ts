import {ToolPermissionDefaults, permissionError} from './tool-permissions';
import {mcpToolId} from '@nestos/tools/mcp-contracts';
import {isPermissionExemptTool, resolveToolAccess, type ToolPermissionDefault} from '@nestos/llm-tasks/contracts';
import { toolGrant, saveToolGrant, type ToolGrantTarget } from './tool-grants';
import { ToolboxDrawers, drawerKind, ungroupedId, type Drawer, type DrawerKind } from './toolbox-drawers';
import { randomUUID, t } from '@nestos/common';
import { type SystemPromptDefinition } from '@nestos/llm-tasks/contracts';
import { mcpConfiguration, type MCPServer } from '@nestos/tools/mcp-contracts';
import { type LLMProvider, type LLMConnection } from '@nestos/driver-llm/contracts';
import { type AgentDefinition, type LLMSkill } from '@nestos/kernel-adapters/contracts';
import { type ICommandBus } from '@nestos/llm-session/contracts';
import { type FlowDraft } from '@nestos/llm-flow/contracts';
import { FlowCommand } from '@nestos/llm-session';
import type { ApplicationAgentPort } from '@nestos/app-contracts/services';
import type { FSNode, IFileSystem } from '@nestos/vfs-core';
import { TOOLBOX_KINDS, toolboxPath, toolboxSourcePath, type ToolboxKind } from './toolbox-identity';
import { defaultToolDrawers } from './tool-groups';
import { createToolboxFiles } from './toolbox-files';
import { ToolboxImportTrace } from './toolbox-import-trace';
import { ProviderTemplates } from './provider-templates';
import { planAgentFlowExport, publishAgentFlows, rewriteAgentFlow, rewriteFlowCalls } from './agent-flow-archive';
import type { ToolboxInventory, ToolboxNavigation } from '@nestos/app-contracts/services';

type Directory = ToolboxNavigation['directories'][number];
type ReadDirectory = (path: string) => Promise<Directory>;
interface GroupScan {
    read?: ReadDirectory;
    groups: Drawer[];
    resources: Array<{path: string; kind: DrawerKind; groupId?: string}>;
    directories: string[];
}

/** One navigation owns the mounted paths and revisions used for both drawers and the tree. */
function navigationReader(files: IFileSystem): ReadDirectory {
    const pending = new Map<string, Promise<Directory>>();
    const load = async (path: string) => {
        const [node, nodes] = await Promise.all([files.driver.getNode(path), files.driver.getChildren(path)]);
        return {path, node, nodes, revision: files.revision};
    };
    return path => {
        const current = pending.get(path);
        if (current) return current;
        const next = load(path);
        pending.set(path, next);
        return next;
    };
}

/** Install related subscriptions as a group, including rollback if any source is unavailable. */
export function subscribeToolboxSources(...sources: Array<() => (() => void) | undefined>): () => void {
    const stops: Array<() => void> = [];
    const release = () => {
        const failures: unknown[] = [];
        for (const stop of stops.splice(0).reverse()) {
            try {stop();} catch (error) {failures.push(error);}
        }
        if (failures.length) throw new AggregateError(failures, 'Toolbox observation cleanup failed');
    };
    try {
        for (const subscribe of sources) {
            const stop = subscribe();
            if (stop) stops.push(stop);
        }
        return release;
    } catch (error) {
        try {release();} catch (cleanup) {throw new AggregateError([error, cleanup], 'Toolbox observation failed');}
        throw error;
    }
}

/** Resource creation retains the owning services' identity and validation rules. */
export class ToolboxResources {
    readonly toolPackages?: import('@nestos/app-contracts/services').ToolPackages;
    readonly flowInstallations?: import('@nestos/app-contracts/services').FlowInstallations;
    readonly drawers: ToolboxDrawers;
    private initialized?: Promise<void>;
    private readonly templates: ProviderTemplates;
    private readonly permissions: ToolPermissionDefaults;
    get providerTemplates(): Array<{id: string; name: string}> { return this.templates.list(); }
    constructor(readonly sources: Record<ToolboxKind, IFileSystem>, private readonly agents: ApplicationAgentPort, private readonly commands: ICommandBus, settings: IFileSystem,
        private readonly inventory?: ToolboxInventory & { refresh(): Promise<void> },
        private readonly defaultDrawers: readonly Drawer[] = [], providerTemplates: readonly LLMProvider[] = [],
        installation: {toolPackages?: import('@nestos/app-contracts/services').ToolPackages; flowInstallations?: import('@nestos/app-contracts/services').FlowInstallations} = {},
        private readonly remoteChanges?: (listener: () => void) => () => void,
        private readonly prepareAgentProject?: (agentId: string, projectId: string) => Promise<void>) {
        this.toolPackages = installation.toolPackages; this.flowInstallations = installation.flowInstallations;
        this.permissions = new ToolPermissionDefaults(settings, '/');
        this.drawers = new ToolboxDrawers(settings); this.templates = new ProviderTemplates(providerTemplates, () => this.agents.getProviders(), this.agents);
    }
    /** Prepare the whole navigation read model where the source services live. */
    async navigation(refresh = true): Promise<ToolboxNavigation> {
        if (refresh) await this.inventory?.refresh();
        const files = createToolboxFiles(this.sources);
        let stale = false;
        const stop = files.onAny!(() => { stale = true; });
        try {
            const read = navigationReader(files);
            const [loadedDirectories, descriptions] = await Promise.all([this.prepareGroups(read), this.descriptions(read)]);
            const directories = await Promise.all(['/', ...loadedDirectories].map(read));
            if (stale) for (const directory of directories) Object.assign(directory, { stale: true });
            return { directories, loadedDirectories, descriptions };
        } finally { stop(); await files.dispose(); }
    }
    subscribe(listener: () => void): () => void {
        return subscribeToolboxSources(() => this.agents.onChange(listener), () => this.remoteChanges?.(listener),
            () => this.toolPackages?.onChange?.(listener));
    }
    setDefaultConnection(id: string | null): Promise<void> { return this.agents.setDefaultConnection(id); }
    setModelDefault(operation: import('@nestos/kernel-adapters/contracts').ModelOperation, id: string | null): Promise<void> { return this.agents.setModelDefault(operation, id); }
    toolGrant = toolGrant;
    getAgents(): Promise<AgentDefinition[]> { return this.agents.getAgents(); }
    hasProvider(id: string): boolean { return this.agents.getProviders().some(item => item.id === id); }
    setToolGrant(tool: ToolGrantTarget, agentId: string, enabled: boolean): Promise<void> { return saveToolGrant(this.agents, tool, agentId, enabled); }
    async getToolPermission(toolId: string): Promise<ToolPermissionDefault> {
        const {id, sideEffect} = this.permissionTarget(toolId);
        const stored = (await this.permissions.read([id])).get(id)!;
        return {...stored, ...resolveToolAccess(sideEffect), exempt: isPermissionExemptTool(id)};
    }
    async saveToolPermission(toolId: string, value: ToolPermissionDefault, operationId: string): Promise<ToolPermissionDefault> {
        const {id, sideEffect} = this.permissionTarget(toolId);
        const saved = await this.permissions.save(id, value, operationId);
        return {...saved, ...resolveToolAccess(sideEffect), exempt: false};
    }
    private permissionTarget(toolId: string): {id: string; sideEffect?: string} {
        const tool = this.inventory?.tools.get(toolId);
        if (!tool) throw permissionError('TOOL_PERMISSION_TOOL_UNAVAILABLE');
        return {id: tool.serverId ? mcpToolId(tool.serverId, tool.name) : tool.id.slice('builtin:'.length), sideEffect: tool.sideEffect};
    }
    private async prepareGroups(read?: ReadDirectory): Promise<string[]> {
        await (this.initialized ??= this.drawers.init().catch(error => { this.initialized = undefined; throw error; }));
        return this.refreshGroups(this.inventory ? defaultToolDrawers(this.inventory) : [], read);
    }
    private async refreshGroups(toolGroups: readonly Drawer[], read?: ReadDirectory): Promise<string[]> {
        const scan: GroupScan = {read, groups: [...toolGroups, ...this.defaultDrawers], resources: [],
            directories: TOOLBOX_KINDS.map(kind => '/' + kind)};
        const {resources, directories} = scan;
        for (const group of toolGroups) for (const path of group.paths) resources.push({ path, kind: 'tools', groupId: group.id });
        const skills = read ? (await read('/skills')).nodes.map(node => node.path)
            : (await this.agents.getSkills()).map(skill => toolboxPath('skills', '/' + skill.id));
        for (const path of skills) resources.push({path, kind: 'skills'});
        for (const kind of ['agents', 'flows', 'prompts', 'mcp'] as const) await this.scanGroups(kind, '/', scan);
        for (const item of resources) item.groupId ??= this.defaultDrawers.find(group => group.kind === item.kind && group.paths.includes(item.path))?.id;
        this.drawers.setCatalog(resources, scan.groups);
        return directories;
    }
    private async scanGroups(kind: DrawerKind, parent: string, scan: GroupScan, group?: Drawer): Promise<void> {
        const {read, resources} = scan;
        const nodes = read ? (await read(toolboxPath(kind, parent))).nodes : await this.sources[kind].driver.getChildren(parent);
        for (const node of nodes) {
            if (node.name.startsWith('.') || node.name === 'system-prompts') continue;
            const local = read ? toolboxSourcePath(node.path) : node.path;
            const path = toolboxPath(kind, local);
            if (node.type === 'file') {
                if (kind !== 'agents' || path.endsWith('.agent')) resources.push({ path, kind, groupId: group?.id });
            } else await this.scanDirectory(kind, local, node, scan, group);
        }
    }
    private async scanDirectory(kind: DrawerKind, local: string, node: FSNode, scan: GroupScan, group?: Drawer) {
        const path = toolboxPath(kind, local);
        if (kind === 'agents' || kind === 'flows') scan.directories.push(path);
        if (kind === 'agents' && local === '/default') return this.scanGroups(kind, local, scan);
        const name = String(node.metadata?.title ?? node.name);
        const next: Drawer = {id: '/drawers/legacy-' + encodeURIComponent(path), kind,
            name: group ? group.name + ' / ' + name : name, paths: []};
        scan.groups.push(next);
        await this.scanGroups(kind, local, scan, next);
    }
    async create(kind: ToolboxKind, name: string, providerId?: string, providerTemplateId?: string, projectId?: string): Promise<string> {
        if (!name.trim()) throw new Error(t('toolbox.nameRequired'));
        name = name.trim();
        if (kind === 'cells') throw Object.assign(new Error('Use the Cells configuration editor to manage node connections'), {code: 'ECAPABILITY'});
        if (kind === 'tools') throw new Error(t('toolbox.toolsCreate'));
        const id = randomUUID();
        if (kind === 'providers' || kind === 'connections') return this.createModel(kind, id, name, providerId, providerTemplateId);
        if (kind === 'prompts') {
            await this.agents.saveSystemPrompt({ id, name, content: [] });
            return toolboxPath(kind, '/' + id);
        }
        if (kind === 'mcp') {
            await this.agents.saveMCPServer({ id, name, transport: 'http', status: 'idle' });
            return toolboxPath(kind, '/' + id);
        }
        if (kind === 'agents') {
            if (projectId) {
                if (!this.prepareAgentProject) throw new Error('Project-scoped Agent creation is unavailable');
                await this.prepareAgentProject(id, projectId);
            }
            await this.agents.saveAgent({ id, name, type: 'agent', description: '', config: {} });
            return toolboxPath(kind, this.agents.getAgentResourceId(id)!);
        }
        if (kind === 'flows') {
            await this.commands.execute(FlowCommand.DraftCreate, { id, name });
            return toolboxPath(kind, '/' + id + '.flow');
        }
        const now = Date.now();
        await this.agents.saveSkill({ id, name, type: 'prompt', enabled: false, description: '', instructions: '', tools: [],
            triggerPatterns: [], autoLoad: false, priority: 50, createdAt: now, modifiedAt: now });
        return toolboxPath(kind, '/' + id);
    }
    async createInDrawer(kind: ToolboxKind, name: string, drawer: string, providerId?: string, providerTemplateId?: string): Promise<string> {
        const path = await this.create(kind, name, providerId, providerTemplateId);
        if (kind === 'providers' || kind === 'connections') return path;
        try { await this.drawers.assign([{ path, name: drawer }]); return path; }
        catch (error) {
            try {
                if (kind === 'prompts') await this.agents.deleteSystemPrompt(path.split('/').pop()!);
                else if (kind === 'skills') await this.agents.deleteSkill(path.split('/').pop()!);
                    else if (kind === 'mcp') await this.agents.deleteMCPServer(path.split('/').pop()!);
                else await this.sources[kind].driver.delete([path.slice(kind.length + 1)]);
            } catch (cleanup) { throw new AggregateError([error, cleanup], 'Resource creation and cleanup failed'); }
            throw error;
        }
    }
    private async createModel(kind: 'providers' | 'connections', id: string, name: string, selectedProvider?: string, templateId?: string): Promise<string> {
        if (kind === 'providers') id = await this.templates.create(id, name, templateId, provider => this.agents.saveProvider(provider));
        else {
            const providerId = selectedProvider ?? this.agents.getProviders()[0]?.id;
            if (!providerId || !this.agents.getProviders().some(provider => provider.id === providerId)) throw new Error(t('toolbox.providerRequired'));
            await this.agents.saveConnection({ id, name, providerId, enabled: true });
        }
        return toolboxPath(kind, '/' + encodeURIComponent(id));
    }
    private async descriptions(read: ReadDirectory): Promise<ToolboxNavigation['descriptions']> {
        const [agents, skills, flows] = await Promise.all([this.agents.getAgents(), read('/skills'),
            this.commands.execute<FlowDraft[]>(FlowCommand.DraftList, {})]);
        const map: ToolboxNavigation['descriptions'] = new Map();
        for (const item of agents) map.set('agents/' + item.id, { name: item.name, description: item.description, availability: item.availability });
        for (const {path, name, metadata} of skills.nodes) map.set(path.slice(1), {name: String(metadata?.title ?? name),
            description: typeof metadata?.description === 'string' ? metadata.description : undefined});
        for (const item of flows) map.set('flows/' + item.id, {name: item.name,
            description: 'description' in item && typeof item.description === 'string' ? item.description : undefined});
        return map;
    }
    async export(paths: string[], drawers: Array<{ kind: DrawerKind; name: string }> = []): Promise<string> {
        await this.prepareGroups();
        const entries = [];
        const queue = [...new Set(paths)], selected = new Map<string, ToolboxDefinition>();
        for (const path of queue) selected.set(path, await this.exportData(path));
        const agents = [...selected].filter(([path]) => path.startsWith('/agents/')).map(([, data]) => data as AgentDefinition);
        for (const agent of [...agents]) for (const id of compositionReferences(agent)) {
            const source = await this.agents.getAgentConfig(id), resource = this.agents.getAgentResourceId(id);
            if (!source || !resource) throw new Error('Composition Agent dependency is unavailable');
            const path = toolboxPath('agents', resource);
            if (selected.has(path)) continue;
            selected.set(path, rewriteAgentFlow(source, new Map())); agents.push(source); queue.push(path);
        }
        const snapshots = await planAgentFlowExport(this.commands, agents);
        for (const [id, snapshot] of snapshots) {
            const path = toolboxPath('flows', '/' + id + '.flow');
            selected.set(path, snapshot.draft); if (!queue.includes(path)) queue.push(path);
        }
        for (const path of queue) {
            const kind = path.split('/')[1] as ToolboxKind;
            const data = selected.get(path) ?? await this.exportData(path);
            for (const id of promptIds(kind, data)) {
                const dependency = toolboxPath('prompts', '/' + encodeURIComponent(id));
                if (!queue.includes(dependency)) queue.push(dependency);
            }
            const group = this.drawers.forPath(path);
            entries.push({ kind, data: kind === 'mcp' ? mcpConfiguration(data as MCPServer) : data, drawer: group && group.id === ungroupedId(group.kind) ? '' : group?.name });
        }
        return JSON.stringify({ format: 'itookit.toolbox', version: 1, entries, drawers }, null, 2);
    }
    private async exportData(path: string): Promise<ToolboxDefinition> {
        const kind = path.split('/')[1] as ToolboxKind, source = this.sources[kind], local = path.slice(kind.length + 1);
        if (!source || kind !== 'prompts' && kind !== 'skills' && (await source.driver.getNode(local))?.type !== 'file') throw new Error(t('toolbox.selectFiles'));
        let data = kind === 'providers' ? await this.agents.getFullProvider(decodeURIComponent(local.slice(1)))
            : kind === 'prompts' ? await this.agents.getSystemPrompt(decodeURIComponent(local.slice(1)))
            : kind === 'connections' ? await this.agents.getFullConnection(decodeURIComponent(local.slice(1)))
            : kind === 'mcp' ? (await this.agents.getMCPServers()).find(item => item.id === decodeURIComponent(local.slice(1)))
            : kind === 'skills' ? (await this.agents.getSkills()).find(item => item.id === local.slice(1))
            : JSON.parse(await source.driver.readContent(local, { encoding: 'utf-8' }));
        if (!data) throw new Error(t('toolbox.resourceMissing'));
        if (kind === 'agents') {
            data = rewriteAgentFlow(data as AgentDefinition, new Map());
        }
        return data;
    }
    async import(content: string): Promise<string[]> {return (await this.importWithReport(content)).paths;}
    async importWithReport(content: string): Promise<{paths: string[]; installations: import('@nestos/app-contracts/services').FlowInstallationReport[]}> {
        const trace = new ToolboxImportTrace(), installations: import('@nestos/app-contracts/services').FlowInstallationReport[] = [];
        const paths = await trace.run(() => this.importArchive(content, trace, installations));
        return {paths, installations};
    }
    private async importArchive(content: string, trace: ToolboxImportTrace, installations: import('@nestos/app-contracts/services').FlowInstallationReport[]): Promise<string[]> {
        const archive = JSON.parse(content);
        trace.step('validate');
        if (archive?.format !== 'itookit.toolbox' || archive.version !== 1 || !Array.isArray(archive.entries)) throw new Error(t('toolbox.importInvalid'));
        for (const entry of archive.entries) {
            validateEntry(entry);
            if (entry.drawer !== undefined && typeof entry.drawer !== 'string') throw new Error(t('toolbox.importInvalid'));
            if (entry.kind === 'tools') await this.toolReference(entry.data.id);
        }
        const drawers = archive.drawers ?? [];
        if (!Array.isArray(drawers) || drawers.some(group => !group || !drawerKind(group.kind) || typeof group.name !== 'string' || !group.name.trim())) throw new Error(t('toolbox.importInvalid'));
        trace.step('prepare'); await this.prepareGroups();
        const plan = planImport(archive.entries);
        const created: string[] = [];
        try {
            const written = await this.writeArchivePlan(plan, trace, created);
            const grouped = plan.flatMap(entry => entry.drawer === undefined ? [] : [{ path: written.get(entry.id)!, name: entry.drawer }]);
            trace.step('groups');
            if (grouped.length || drawers.length) await this.drawers.assign(grouped, drawers, { restoreNames: true });
            for (const entry of plan) if (entry.kind === 'flows') {
                trace.step('dependencies', entry.kind); const report = await this.flowInstallations?.ensure(entry.id);
                if (report) installations.push(report);
            }
            trace.dependencies(installations);
            return plan.map(entry => written.get(entry.id)!);
        } catch (error) {
            return this.rollbackImport(created, error, trace);
        }
    }
    private async writeArchivePlan(plan: ReturnType<typeof planImport>, trace: ToolboxImportTrace, created: string[]): Promise<Map<string, string>> {
        const ordered = plan.map((entry, index) => ({ entry, index }))
            .sort((a, b) => archiveWriteRank(a.entry) - archiveWriteRank(b.entry));
        const written = new Map<string, string>();
        let preparedAgentFlows = false;
        for (const { entry, index } of ordered) {
            if (entry.kind === 'agents' && !preparedAgentFlows) { await publishAgentFlows(this.commands, plan); preparedAgentFlows = true; }
            trace.step('write', entry.kind, index);
            const path = await this.importEntry(entry.kind, entry.data, entry.id);
            created.push(path); written.set(entry.id, path);
        }
        return written;
    }
    private async rollbackImport(created: string[], error: unknown, trace: ToolboxImportTrace): Promise<never> {
        const errors = [error];
        for (const path of created.reverse()) {
            const kind = path.split('/')[1] as ToolboxKind;
            try { if (kind === 'tools') continue;
                if (kind === 'providers') await this.agents.deleteProvider(decodeURIComponent(path.split('/').pop()!));
                else if (kind === 'connections') await this.agents.deleteConnection(decodeURIComponent(path.split('/').pop()!));
                else if (kind === 'prompts') await this.agents.deleteSystemPrompt(decodeURIComponent(path.split('/').pop()!));
                else if (kind === 'skills') await this.agents.deleteSkill(path.split('/').pop()!);
                else if (kind === 'mcp') await this.agents.deleteMCPServer(decodeURIComponent(path.split('/').pop()!));
                else await this.sources[kind].driver.delete([path.slice(kind.length + 1)]);
            } catch (cleanup) { trace.rollbackFailed(cleanup); errors.push(cleanup); }
        }
        if (errors.length > 1) throw new AggregateError(errors, 'Toolbox import and cleanup failed');
        throw error;
    }
    private async toolReference(id: string): Promise<string> {
        const local = '/' + encodeURIComponent(id);
        if (!await this.sources.tools.driver.exists(local)) throw new Error(t('toolbox.toolSourceMissing'));
        return toolboxPath('tools', local);
    }
    private async importEntry(kind: ToolboxKind, data: ToolboxDefinition, id: string): Promise<string> {
        if (kind === 'tools') return this.toolReference(data.id);
        if (kind === 'prompts') {
            await this.agents.saveSystemPrompt({ ...data as SystemPromptDefinition, id });
            return toolboxPath(kind, '/' + id);
        }
        if (kind === 'providers' || kind === 'connections') return this.importModel(kind, data, id);
        if (kind === 'mcp') {
            await this.agents.saveMCPServer({ ...data as MCPServer, id, status: 'idle', tools: [], resources: [], prompts: [] });
            return toolboxPath(kind, '/' + id);
        }
        if (kind === 'agents') {
            await this.agents.saveAgent({ ...data as AgentDefinition, id });
            return toolboxPath(kind, this.agents.getAgentResourceId(id)!);
        }
        if (kind === 'skills') {
            await this.agents.saveSkill({ ...data as LLMSkill, id, createdAt: Date.now(), modifiedAt: Date.now() });
            return toolboxPath(kind, '/' + id);
        }
        return this.importFlow(data as FlowDraft, id);
    }
    private async importModel(kind: 'providers' | 'connections', data: ToolboxDefinition, id: string): Promise<string> {
        if (kind === 'providers') await this.agents.saveProvider({ ...data as LLMProvider, id, isBuiltin: false });
        else {
            const connection = data as LLMConnection;
            await this.agents.saveConnection({ ...connection, id, metadata: { ...connection.metadata, isSystemDefault: false } });
        }
        return toolboxPath(kind, '/' + encodeURIComponent(id));
    }
    private async importFlow(data: FlowDraft, id: string): Promise<string> {
        const created = await this.commands.execute<FlowDraft>(FlowCommand.DraftCreate, { id, name: data.name });
        const draft = { ...data, id, baseRevision: undefined, draftVersion: created.draftVersion, updatedAt: Date.now() };
        try {
            await this.commands.execute(FlowCommand.DraftSave, { draft, expectedDraftVersion: created.draftVersion });
        } catch (error) {
            await this.sources.flows.driver.delete(['/' + id + '.flow']); throw error;
        }
        return toolboxPath('flows', '/' + id + '.flow');
    }
}
function validateEntry(entry: { kind?: string; data?: Record<string, unknown> }): void {
    const data = entry?.data;
    if (!data || typeof data.name !== 'string' || !data.name.trim()) throw new Error(t('toolbox.importInvalid'));
    if (entry.kind === 'prompts' && typeof data.id === 'string' && Array.isArray(data.content) && data.content.every(value => typeof value === 'string')
        && (data.presets === undefined || Array.isArray(data.presets) && data.presets.every(value => value && typeof value.name === 'string' && typeof value.prompt === 'string'))) return;
    if (entry.kind === 'providers' && typeof data.implementation === 'string' && Array.isArray(data.models)) return;
    if (entry.kind === 'connections' && typeof data.providerId === 'string') return;
    if (entry.kind === 'tools' && typeof data.id === 'string') return;
    if (entry.kind === 'agents' && ['agent', 'composite', 'tool', 'workflow'].includes(String(data.type)) && data.config && typeof data.config === 'object') return;
    if (entry.kind === 'skills' && typeof data.instructions === 'string' && typeof data.enabled === 'boolean'
        && Array.isArray(data.tools) && Array.isArray(data.triggerPatterns) && typeof data.autoLoad === 'boolean' && typeof data.priority === 'number'
        && ['builtin', 'http', 'shell', 'prompt', 'mcp', 'custom'].includes(String(data.type))) return;
    if (entry.kind === 'mcp' && ['http', 'stdio'].includes(String(data.transport))) return;
    if (entry.kind === 'flows' && Array.isArray(data.nodes) && Array.isArray(data.edges)) return;
    throw new Error(t('toolbox.importInvalid'));
}

type ToolboxDefinition = SystemPromptDefinition | AgentDefinition | LLMSkill | FlowDraft | MCPServer | LLMProvider | LLMConnection;
function compositionReferences(agent: AgentDefinition): string[] {
    return agent.composition ? [agent.composition.coordinatorAgentId, ...agent.composition.memberAgentIds] : [];
}
function archiveWriteRank(entry: { kind: ToolboxKind; data: ToolboxDefinition }): number {
    return entry.kind !== 'agents' ? 0 : (entry.data as AgentDefinition).composition ? 2 : 1;
}
function planImport(entries: Array<{ kind: ToolboxKind; data: ToolboxDefinition; drawer?: string }>) {
    const plan = entries.map(entry => ({ ...entry, id: randomUUID() }));
    const replacements = new Map(plan.map(entry => [entry.kind + '/' + entry.data.id, entry.id]));
    for (const entry of plan) {
        if (entry.kind === 'agents' || entry.kind === 'flows') {
            entry.data = structuredClone(entry.data);
            rewritePromptReferences(entry.kind, entry.data, id => replacements.get('prompts/' + id) ?? id);
            if (entry.kind === 'agents') entry.data = rewriteAgentFlow(entry.data as AgentDefinition, replacements);
            else rewriteFlowCalls(entry.data as FlowDraft, replacements);
        }
        if (entry.kind === 'connections') {
            const connection = entry.data as LLMConnection;
            entry.data = { ...connection, providerId: replacements.get('providers/' + connection.providerId) ?? connection.providerId };
        }
    }
    const rank = (kind: ToolboxKind) => kind === 'providers' || kind === 'prompts' ? 0 : kind === 'connections' ? 1 : 2;
    return plan.sort((a, b) => rank(a.kind) - rank(b.kind));
}


function rewritePromptReferences(kind: ToolboxKind, data: ToolboxDefinition, resolve: (id: string) => string): void {
    const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object') return;
        const item = value as Record<string, unknown>;
        if (typeof item.systemPromptId === 'string') item.systemPromptId = resolve(item.systemPromptId);
        for (const child of Object.values(item)) visit(child);
    };
    if (kind === 'agents') visit((data as AgentDefinition).config);
    const visitFlow = (flow: FlowDraft): void => {
        visit(flow.defaults);
        for (const node of flow.nodes) visit(node.config);
        for (const child of flow.functions ?? []) visitFlow(child);
    };
    if (kind === 'flows') visitFlow(data as FlowDraft);
}
function promptIds(kind: ToolboxKind, data: ToolboxDefinition): string[] {
    const ids: string[] = [];
    rewritePromptReferences(kind, structuredClone(data), id => { ids.push(id); return id; });
    return ids;
}
