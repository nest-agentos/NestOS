import {mountAccountUsage} from '../editors/account-usage';
import {mountHourlyUsage} from '../editors/harness/hourly-usage';
import {t} from '@nestos/common';
import { ChannelSettingsEditor } from '../editors/ChannelSettingsEditor';
import { CellsSettingsEditor } from '../editors/CellsSettingsEditor';
import type { InitialFilesPort } from '../editors/initial-files';
import type { DiscussionGroupControls } from '../editors/discussion-groups';
import type { MCPServer, MCPDiscovery } from '@nestos/tools/mcp-contracts';
import type {ConfigurationFormControls} from '@nestos/ui-common-adapter';
import {editorResourceId} from '@nestos/ui-common-adapter';
// @file app-settings/factories/settingsFactory.ts
import type { IConnectionService, MediaProbeExamples } from '@nestos/kernel-adapters/contracts';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import type { IAgentManagementService } from '@nestos/kernel-adapters/contracts';
import type {EditorFactory, IEditor} from '@nestos/ui-common-adapter';
import type { SettingsPort as SettingsService } from '@nestos/app-contracts/settings';
import {resolveSettingsPage} from '../engine/SettingsEngine';

import { TagSettingsEditor } from '../editors/TagSettingsEditor';
import { ContactSettingsEditor } from '../editors/ContactSettingsEditor';
import { StorageSettingsEditor } from '../editors/StorageSettingsEditor';
import { AboutSettingsEditor } from '../editors/AboutSettingsEditor';
import { RecoverySettingsEditor } from '../editors/RecoverySettingsEditor';
import { LogSettingsEditor } from '../editors/LogSettingsEditor';
import { SystemFSExploreEditor, type FileBrowserConnector } from '../editors/SystemFSExploreEditor';
import { AppearanceSettingsEditor, type AppearanceDocuments } from '../editors/AppearanceSettingsEditor';
import {modelDefaultsTabs, type MountSettingsSection} from './model-defaults-tabs';

/** Injected UI editors from @nestos/llm-ui-adapter (to avoid upward dependency). */
export interface LLMUIEditors {
    ModelDefaultsEditor: new (container: HTMLElement, service: IConnectionService, options: EditorOptions, ocr?: import('@nestos/app-contracts/services').OcrControls) => IEditor;
    ProviderSettingsEditor: new (container: HTMLElement, service: IConnectionService, options: EditorOptions, examples?: MediaProbeExamples) => IEditor;
    ConnectionSettingsEditor: new (container: HTMLElement, service: IConnectionService, options: EditorOptions) => IEditor;
    MCPSettingsEditor: new (container: HTMLElement, service: IAgentManagementService, options: EditorOptions, controls?: ConfigurationFormControls<MCPServer,MCPDiscovery>) => IEditor;
    CostEditor: new (container: HTMLElement, service: IAgentManagementService, options: EditorOptions) => IEditor;
    SystemPromptSettingsEditor: new (container: HTMLElement, service: IAgentManagementService, options: EditorOptions) => IEditor;
}

export interface SettingsFactoryOptions {
    hostExtensions?: import('@nestos/app-contracts').HostExtensionAdmin;
    channelSettingsPath?: string;
    cellsManagement?: import('@nestos/app-contracts').CellsManagement;
    userPermissions?: import('@nestos/app-contracts').CellsIdentityManagement;
    saveLanguage?: (locale: import('@nestos/common').Locale) => Promise<void>;
    cells?: import('@nestos/app-contracts/services').ProjectRemoteMountPort;
    remoteTerminals?: import('@nestos/app-contracts/services').RemoteTerminals;
    serverTerminals?: import('@nestos/app-contracts/services').ServerTerminals;
    reportClientDiagnostic?: import('@nestos/app-contracts/services').ApplicationBackend['reportClientDiagnostic'];
    diagnostics?: import('@nestos/app-contracts/services').ApplicationDiagnostics;
    mediaProbeExamples?: MediaProbeExamples;
    ocr?: import('@nestos/app-contracts/services').OcrControls;
    modelDefaultsSection?: MountSettingsSection;
    dreamDefaultsSection?: MountSettingsSection;
    settingsService: SettingsService | (() => Promise<SettingsService>);
    initialAppearance?: () => AppearanceDocuments | undefined;
    agentService: IAgentManagementService;
    connectionService: IConnectionService;
    llmUiEditors: LLMUIEditors | (() => Promise<LLMUIEditors>);
    connectBrowser: FileBrowserConnector;
    initialFiles?: InitialFilesPort;
    discussionGroups?: DiscussionGroupControls;
    restoreFlows?: () => Promise<number>;
    requestDelete?: import('@nestos/ui-common-adapter').EditorHostContext['requestDelete'];
}
export const createSettingsFactory = ({ settingsService, initialAppearance, agentService, connectionService, llmUiEditors,
    reportClientDiagnostic,
    connectBrowser, restoreFlows, initialFiles, discussionGroups, requestDelete, ocr, mediaProbeExamples, diagnostics, serverTerminals, remoteTerminals, cells, cellsManagement, hostExtensions, channelSettingsPath, userPermissions, saveLanguage, modelDefaultsSection, dreamDefaultsSection }: SettingsFactoryOptions): EditorFactory => {
    const settings = () => typeof settingsService === 'function' ? settingsService() : settingsService;
    return async (container: HTMLElement, options: EditorOptions) => {
        const appearance = initialAppearance;
        initialAppearance = undefined;
        if (requestDelete) options = { ...options, hostContext: { toggleSidebar: () => {}, navigate: async () => {}, ...options.hostContext, requestDelete } };
        const resource = editorResourceId(options) || '';
        const nodeId = resolveSettingsPage(resource) ?? resource;
        const editors = ['model-defaults', 'providers', 'connections', 'mcp-servers', 'cost', 'system-prompts'].includes(nodeId)
            ? typeof llmUiEditors === 'function' ? await llmUiEditors() : llmUiEditors : undefined;

        let editor: IEditor | null = null;

        switch (nodeId) {
            case 'user-permissions':
            case 'user-accounts':
            case 'user-modules':
            case 'model-budgets':
            case 'personal-models': {
                if (userPermissions) {
                    const { UserManagementEditor } = await import('../editors/UserManagementEditor');
                    const initialTab = nodeId === 'personal-models' ? 'personal-models' : 'users';
                    editor = new UserManagementEditor(container, userPermissions, options, initialTab, serverTerminals);
                }
                break;
            }
            case 'channel': {
                if (channelSettingsPath) editor = new ChannelSettingsEditor(container, channelSettingsPath, options);
                break;
            }
            case 'cells': editor = new CellsSettingsEditor(container, cells, options); break;
            case 'cells-management': {
                if (cellsManagement) {
                    const [{CellsManagementEditor}] = await Promise.all([
                        import('../editors/CellsManagementEditor'),
                        import('@nestos/common').then(m => m.ensureLocaleDomain('cells')),
                    ]);
                    editor = new CellsManagementEditor(container, cellsManagement, options, cells, userPermissions);
                }
                break;
            }
            case 'audit':
            case 'extensions': {
                if (hostExtensions) {
                    const {HostExtensionsEditor} = await import('../editors/HostExtensionsEditor');
                    editor = new HostExtensionsEditor(container, hostExtensions, options, nodeId === 'audit');
                }
                break;
            }
            case 'terminal': {
                const {TerminalSettingsEditor} = await import('../editors/TerminalSettingsEditor');
                editor = new TerminalSettingsEditor(container, serverTerminals, options, remoteTerminals, reportClientDiagnostic);
                break;
            }
            case 'model-defaults': {
                if (!modelDefaultsSection && !dreamDefaultsSection) { editor = new editors!.ModelDefaultsEditor(container, connectionService, options, ocr); break; }
                return mountModelDefaults(container, editors!, connectionService, options, modelDefaultsSection, dreamDefaultsSection, ocr);
            }
            case 'storage':     editor = new StorageSettingsEditor(container, await settings(), options); break;
            case 'tags':        editor = new TagSettingsEditor(container, await settings(), options); break;
            case 'contacts':    editor = new ContactSettingsEditor(container, await settings(), options); break;
            case 'providers':   editor = new editors!.ProviderSettingsEditor(container, connectionService, options, mediaProbeExamples); break;
            case 'connections': editor = new editors!.ConnectionSettingsEditor(container, connectionService, options); break;
            case 'mcp-servers': editor = new editors!.MCPSettingsEditor(container, agentService, options); break;
            case 'cost': {
                const budgets = userPermissions?.modelBudgets;
                const config = {...options,
                    mountCostAccounts: budgets && ((root: HTMLElement) => mountAccountUsage(root, budgets)),
                    mountCostHistory: cells?.hourlyProjects && cells.projectHourlyUsage
                        ? (root: HTMLElement) => mountHourlyUsage(root, cells) : undefined};
                editor = new editors!.CostEditor(container, agentService, config);
                break;
            }
            case 'system-prompts': editor = new editors!.SystemPromptSettingsEditor(container, agentService, options); break;
            case 'recovery':    editor = new RecoverySettingsEditor(container, agentService, options, restoreFlows, initialFiles, discussionGroups); break;
            case 'log':         editor = new LogSettingsEditor(container, await settings(), options, diagnostics); break;
            case 'about':       editor = new AboutSettingsEditor(container, await settings(), options); break;
            case 'fs-explorer': editor = new SystemFSExploreEditor(container, await settings(), options, connectBrowser); break;
            case 'appearance':  editor = new AppearanceSettingsEditor(container, settings, options, saveLanguage, appearance?.()); break;
            default:
                container.innerHTML = `<div style="padding:2rem;text-align:center;color:#666">Select a setting category</div>`;
                return { init: async () => {}, destroy: async () => {}, getText: () => '', setText: () => {}, focus: () => {}, getMode: () => 'render', switchToMode: async () => {}, setTitle: () => {}, setReadOnly: () => {}, isDirty: () => false, setDirty: () => {}, commands: {}, getHeadings: async () => [], getSearchableText: async () => '', getSummary: async () => null, search: async () => [], gotoMatch: () => {}, clearSearch: () => {}, on: () => () => {}, navigateTo: async () => {} } as unknown as IEditor;
        }

        if (editor) {
            // @ts-ignore BaseSettingsEditor has init method
            await editor.init(container);
        }

        return editor!;
    };
};

async function mountModelDefaults(container: HTMLElement, editors: LLMUIEditors, service: IConnectionService, options: EditorOptions,
    mountSection: SettingsFactoryOptions['modelDefaultsSection'], dreamSection: SettingsFactoryOptions['dreamDefaultsSection'], ocr: SettingsFactoryOptions['ocr']): Promise<IEditor> {
    const extraTabs = dreamSection ? [{label: t('modelDefaults.dreamTab'), mount: dreamSection}] : [];
    const tabs = modelDefaultsTabs(container, mountSection, extraTabs);
    const hadSettingsClass = container.classList.contains('settings-root');
    container.classList.add('settings-root', 'model-defaults-host');
    const editor = new editors.ModelDefaultsEditor(tabs.models, service, options, ocr);
    const destroy = editor.destroy.bind(editor);
    editor.destroy = async () => {
        try { await destroy(); } finally {
            tabs.destroy();
            container.classList.remove('model-defaults-host');
            if (!hadSettingsClass) container.classList.remove('settings-root');
        }
    };
    try {
        // The injected settings editors expose their initialization hook.
        await (editor as IEditor & {init(container: HTMLElement): Promise<void>}).init(tabs.models);
        return editor;
    } catch (error) {
        await editor.destroy();
        throw error;
    }
}
