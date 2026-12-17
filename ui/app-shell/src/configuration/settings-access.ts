import {connectEditorLifecycle} from '../browser/editor-connector';
import {ConfigurationDeletionDialog} from './delete-dialog';
import {saveInterfaceLanguage} from './interface-language';
import { createSettingsFactory, createSettingsNavigation, harnessSettingsSections } from '@nestos/app-settings';
import type { SettingsFactoryOptions } from '@nestos/app-settings';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import type { KanbanService } from '@nestos/kanban/contracts';
import { APPLICATION_WORKSPACES } from '@nestos/app-contracts';
import type { SettingsWorkspaceSource } from '@nestos/app-contracts/settings';
import type { EditorFactory } from '@nestos/ui-common-adapter';
import type { IFileSystem } from '@nestos/vfs-core';
import type { WorkspaceConfig } from '../types';
import { READING_BACKGROUND_DOCUMENT, traceBoot } from '@nestos/common';
import { lazyResource } from '../lifecycle/lazy-resource';
import mediaProbeExamples from '../config/media-probe-examples.json';
import {defaultDiscussionGroups} from '../rooms/catalog';

type Options = Omit<SettingsFactoryOptions, 'settingsService' | 'initialFiles' | 'discussionGroups'> & { excludedPages?: readonly string[]; kanban?: KanbanService };
export interface SettingsAccess { factory: EditorFactory; files(): IFileSystem; close(): Promise<void> }
/** Navigation is local; settings data and recovery capabilities load on first use. */
export function createSettingsAccess(backend: ApplicationBackend, workspaces: () => readonly WorkspaceConfig[], options: Options): SettingsAccess {
    const {kanban, ...rest} = options;
    const mergedOptions = {...rest, ...harnessSettingsSections(backend, kanban)};
    const service = lazyResource(() => traceBoot('settings.service', () => backend.settings(settingsSources(workspaces()))), value => value.dispose());
    const initial = lazyResource(() => backend.initialFiles(), () => {});
    const discussionGroups = backend.discussionGroups && backend.changeDiscussionGroup ? {
        defaults: defaultDiscussionGroups, discussionGroups: backend.discussionGroups.bind(backend),
        changeDiscussionGroup: backend.changeDiscussionGroup.bind(backend),
    } : undefined;
    let navigation: ReturnType<typeof createSettingsNavigation> | undefined, editor: EditorFactory | undefined;
    const factory: EditorFactory = async (element, config) => {
        editor ??= createSettingsFactory({ ...mergedOptions, discussionGroups, serverTerminals: backend.serverTerminals, remoteTerminals: backend.remoteTerminals,
            reportClientDiagnostic: backend.reportClientDiagnostic?.bind(backend), diagnostics: backend.diagnostics,
            mediaProbeExamples: mergedOptions.mediaProbeExamples ?? mediaProbeExamples, settingsService: service.get, initialFiles: {
            list: async () => (await initial.get()).list(), restore: async ids => (await initial.get()).restore(ids),
            prepareDependencies: async ids => (await initial.get()).prepareDependencies(ids),
        } });
        return editor(element, config);
    };
    return { factory, files: () => navigation ??= createSettingsNavigation({ excludedPages: mergedOptions.excludedPages }),
        close: async () => { await Promise.all([service.close(), initial.close()]); } };
}
function settingsSources(workspaces: readonly WorkspaceConfig[]): SettingsWorkspaceSource[] {
    const fileWorkspaces = new Set<string>(APPLICATION_WORKSPACES);
    return workspaces.filter(workspace => (workspace.files || fileWorkspaces.has(workspace.workspaceName))
        && !['settings', 'skills', 'toolbox', 'twin', 'kanban'].includes(workspace.type ?? ''))
        .map(workspace => ({ name: workspace.workspaceName, description: workspace.title,
            ...(workspace.files ? { fs: workspace.files.fs } : { workspace: workspace.workspaceName }) }));
}

type SettingsHost = Pick<import('../types').AppOptions, 'services' | 'backend' | 'userPermissions' | 'hostExtensions' |
    'channelSettingsPath' | 'cellsManagement' | 'ui' | 'initialRead'>;

function initialAppearance(read: SettingsHost['initialRead']) {
    const documents = read?.documents?.value, names = read?.request.documents;
    if (!documents || !names?.includes('theme') || !names.includes(READING_BACKGROUND_DOCUMENT)) return;
    return {theme: documents.theme, readingBackground: documents[READING_BACKGROUND_DOCUMENT]};
}

export function settingsWorkspace(host: SettingsHost, workspaces: () => readonly WorkspaceConfig[],
    ocr: import('./ocr-controls').OcrConfigurationControls, toolbox: boolean) {
    const {services, backend, userPermissions, hostExtensions, channelSettingsPath, cellsManagement, ui} = host;
    const deletion = new ConfigurationDeletionDialog(services.configuration, undefined, ocr.deletionImpact);
    return createSettingsAccess(backend, workspaces, {
        initialAppearance: () => initialAppearance(host.initialRead),
        cells: services.projects.remoteMounts, channelSettingsPath, hostExtensions, cellsManagement, userPermissions,
        saveLanguage: locale => saveInterfaceLanguage(backend, locale),
        kanban: services.kanban, ocr,
        agentService: services.agentService, connectionService: services.llmDriver, llmUiEditors: ui.llmUiEditors,
        excludedPages: [
            ...(toolbox ? ['cells', 'providers', 'connections', 'mcp-servers', 'system-prompts'] : []),
            ...(channelSettingsPath ? [] : ['channel']),
            ...(hostExtensions ? [] : ['extensions', 'audit']),
            ...(cellsManagement ? [] : ['cells-management']),
            ...(userPermissions ? [] : ['user-permissions']),
        ],
        connectBrowser: (browser, fs, container, factory) => connectEditorLifecycle(browser, fs, container, factory, {readOnly: true}),
        restoreFlows: ui.restoreFlowLibrary ? () => ui.restoreFlowLibrary!(services.commandBus) : undefined,
        requestDelete: targets => deletion.request(targets),
    });
}
