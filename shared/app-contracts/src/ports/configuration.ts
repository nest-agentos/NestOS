/** Shared application capabilities; implementations belong to backend/app-core. */
import type * as VfsContracts from '@nestos/vfs-core';
import type { IFileSystem } from '@nestos/vfs-core';
import type { ToolDefinition } from '@nestos/llm-context';
import type { LLMProvider, ConnectionMeta, ModelTier } from '@nestos/driver-llm/contracts';
import type { AgentDefinition } from '@nestos/kernel-adapters/contracts';
import type { ToolMeta } from '@nestos/tools/contracts';
import type { DrawerKind, Drawer, ToolboxKind } from '../index';
import type { RemoteHarnessAgent } from './projects';

export interface ToolboxTool {
    id: string;
    name: string;
    description: string;
    source: string;
    serverId?: string;
    enabled: boolean;
    sideEffect?: ToolMeta['sideEffect'];
    parameters?: unknown;
}

/** Backend-prepared navigation metadata; source capabilities retain write ownership. */
export interface ToolboxNavigation {
    directories: Array<import('./navigation').NavigationDirectory & { path: string }>;
    loadedDirectories: string[];
    descriptions: Map<string, { name: string; description?: string; availability?: AgentDefinition['availability'] }>;
}

export interface ToolboxResources {
    readonly toolPackages?: import('./flow-installation').ToolPackages;
    readonly flowInstallations?: import('./flow-installation').FlowInstallations;
    readonly providerTemplates: ReadonlyArray<{id: string; name: string}>;
    navigation(): Promise<ToolboxNavigation>;
    readonly sources: Record<ToolboxKind, IFileSystem>;
    readonly drawers: ToolboxDrawers;
    subscribe(listener: () => void): () => void;
    setDefaultConnection(id: string | null): Promise<void>;
    setModelDefault(operation: import('@nestos/kernel-adapters/contracts').ModelOperation, id: string | null): Promise<void>;
    toolGrant: typeof toolGrant;
    getAgents(): Promise<AgentDefinition[]>;
    hasProvider(id: string): boolean;
    getToolPermission(toolId: string): Promise<import('@nestos/llm-tasks/contracts').ToolPermissionDefault>;
    saveToolPermission(toolId: string, value: import('@nestos/llm-tasks/contracts').ToolPermissionDefault, operationId: string): Promise<import('@nestos/llm-tasks/contracts').ToolPermissionDefault>;
    setToolGrant(tool: ToolGrantTarget, agentId: string, enabled: boolean): Promise<void>;
    create(kind: ToolboxKind, name: string, providerId?: string, providerTemplateId?: string, projectId?: string): Promise<string>;
    createInDrawer(kind: ToolboxKind, name: string, drawer: string, providerId?: string, providerTemplateId?: string): Promise<string>;
    export(paths: string[], drawers?: Array<{
        kind: DrawerKind;
        name: string;
    }>): Promise<string>;
    import(content: string): Promise<string[]>;
    importWithReport?(content: string): Promise<{paths: string[]; installations: import('./flow-installation').FlowInstallationReport[]}>;
}

export interface ToolGrantTarget {
    id: string;
    serverId?: string;
}

export declare function toolGrant(tool: ToolGrantTarget, agent: AgentDefinition): {
    readonly key: "toolIds" | "mcpProfileIds";
    readonly id: string;
    readonly ids: readonly string[];
};

export interface ToolboxDrawers {
    snapshot(): readonly Drawer[];
    get(id: string): Drawer | undefined;
    list(kind: DrawerKind): Drawer[];
    forPath(resource: string): Drawer | undefined;
    assign(entries: Array<{
        path: string;
        name: string;
    }>, empty?: Array<{
        kind: DrawerKind;
        name: string;
    }>, options?: {
        restoreNames?: boolean;
    }): Promise<void>;
    relocate(kind: DrawerKind, nodes: Array<{
        oldPath: string;
        newPath: string;
    }>): Promise<void>;
    create(kind: DrawerKind, name: string): Promise<void>;
    rename(group: Drawer, name: string): Promise<void>;
    remove(group: Drawer): Promise<void>;
}

export interface ToolboxInventory {
    readonly remoteAgents: Map<string, RemoteHarnessAgent>;
    readonly remoteAgentSource: VfsContracts.IFileSystem;
    readonly providers: Map<string, {
        id: string;
        name: string;
        icon?: string;
        enabled: boolean;
        configured: boolean;
        /** Affirmative model capabilities from the provider catalog, independent of credentials. */
        capabilityTags?: string[];
        authentication?: 'chatgpt';
        authorizationAvailable?: boolean;
    }>;
    readonly connections: Map<string, {
        providerId: string;
        enabled: boolean;
        credentialsReady?: boolean;
        /** First available configured chat tier (optimal, standard, fast); null when none exists in the catalog. */
        model?: string | null;
        /** A configured model with a supported runtime operation, including image and speech models. */
        configuredModel?: string | null;
        /** Exact primary model and its capabilities, independently of routing tiers. */
        primaryModel?: string | null;
        primaryCapabilityTags?: string[];
        operationModels?: Partial<Record<import('@nestos/kernel-adapters/contracts').ModelOperation, string>>;
        capabilityTags?: string[];
    }>;
    defaultConnectionId?: string;
    modelDefaults?: import('@nestos/kernel-adapters/contracts').ModelDefaults;
    readonly tools: Map<string, ToolboxTool>;
    readonly sources: {
        prompts: VfsContracts.IFileSystem;
        mcp: VfsContracts.IFileSystem;
        tools: VfsContracts.IFileSystem;
        providers: VfsContracts.IFileSystem;
        connections: VfsContracts.IFileSystem;
    };
}

export interface ProviderDeletionImpact {
    revision: string;
    providers: LLMProvider[];
    connections: ConnectionMeta[];
}

export type OcrPageResult = {layout:string} | {code:string};
export interface OcrService {
    recognizePages(pdf: Blob, signal?: AbortSignal): Promise<OcrPageResult[]>;
    readSettings(): Promise<OcrSettings>;
    prepareConfiguration(): Promise<void>;
    preparePromptEditor(): Promise<string>;
    subscribe(listener: () => void): () => void;
    connections(): Promise<OcrConnection[]>;
    save(settings: OcrSettings): Promise<void>;
    label(): Promise<string>;
    ready(): Promise<boolean>;
    recognize(image: Blob, signal?: AbortSignal, mode?: 'text' | 'layout', connectionId?:string): Promise<string>;
}

export interface OcrSettings {
    connectionId?: string;
    systemPromptId: string;
}

export interface OcrConnection {
    native?: boolean;
    connection: ConnectionMeta;
    modelId?: string;
    tier?: ModelTier;
    available: boolean;
    reason?: string;
}

export interface ModelConfigurationCommands {
    inspectProviderDeletion(ids: readonly string[]): Promise<ProviderDeletionImpact>;
    discardPlan(revision: string): void;
    inspectMCPDeletion(ids: readonly string[]): Promise<MCPDeletionImpact>;
    deleteMCPServers(input: {
        revision: string;
    }): Promise<void>;
    deleteProviders(input: {
        revision: string;
    }): Promise<void>;
    deleteResources(target: {
        kind: 'connections' | 'mcp' | 'prompts';
        ids: readonly string[];
    }): Promise<void>;

}

export interface MCPDeletionImpact {
    revision: string;
    ids: string[];
    servers: Array<{
        id: string;
        name: string;
    }>;
}

export interface Catalog {
    listTools(): ToolMeta[];
    getToolDefinitions(): ToolDefinition[];
}

export interface OcrSettingsState {
    value: { connectionId?: string };
    connections: Array<{ id: string; label: string; disabled?: boolean; supported?: boolean; native?: boolean }>;
}

/** Host-owned recognition and configuration ports for settings and chat adapters. */
export interface OcrControls {
    reviewImage?(image: File, source: 'document' | 'paste' | 'chat', signal: AbortSignal): Promise<Array<string | File> | null>;
    readSettings(): Promise<OcrSettingsState>;
    saveSettings(value: OcrSettingsState['value']): Promise<void>;
    openSettings(target: 'models' | 'prompt'): Promise<void>;
    recognize(image: Blob, signal?: AbortSignal): Promise<string>;
    configure(): Promise<boolean>;
    label(): Promise<string>;
    subscribe(listener: () => void): () => void;
}
