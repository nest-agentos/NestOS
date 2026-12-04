import { folderBrowserPath, folderPathFromBrowserPath, projectConversationsPath, remoteSessionPath, resolveBrowserTarget } from '@nestos/app-contracts';
import type { ProjectFolder, ProjectService } from '@nestos/app-contracts/services';
import { ACTION_ICONS, ENTITY_ICONS, FILE_BROWSER_ICONS, t } from '@nestos/common';
import type { FSNode } from '@nestos/vfs-core';
import { sessionCreationReason } from './session-creation-policy';
import type { DirectoryListOptions } from '../workbench/directory-list';

type Actions = NonNullable<DirectoryListOptions['actions']>;
interface Commands {
    decisions?(projectId: string): Promise<void>;
    rooms?(projectId: string): Promise<void>;
    conversations?(path: string): Promise<void>;
    session(path: string): Promise<void>;
    project(): Promise<void>;
    entry(path: string, type: 'file' | 'directory'): Promise<void>;
    report(error: unknown): void;
}

/** Creation follows the source directory permissions, independently of sidebar grouping. */
export async function projectDirectoryActions(path: string, node: FSNode | null, projects: ProjectService | undefined, commands: Commands,
    knownProject?: ProjectFolder | null): Promise<Actions> {
    const target = resolveBrowserTarget(path), actions: Actions = [];
    const run = (action: () => Promise<void>) => () => { void action().catch(commands.report); };
    if (path === '/' && projects) actions.push({id: 'create-project', label: t('project.create'), icon: FILE_BROWSER_ICONS.addFolder, primary: true, run: run(commands.project)});
    if (projects && ['folder', 'project-conversations', 'remote'].includes(target.kind)) {
        const folder = target.kind === 'project-conversations' || target.kind === 'remote' ? target.folder : folderPathFromBrowserPath(path);
        const project = knownProject !== undefined ? knownProject : folder && await projects.forFolder(folder);
        if (project) {
            if (path === folderBrowserPath(project.path)) {
                if (commands.conversations) actions.push({id: 'project-conversations', label: t('project.sessions'),
                    icon: ENTITY_ICONS.chat, iconOnly: false, run: run(() => commands.conversations!(projectConversationsPath(project.path)))});
            }
            if(commands.decisions&&project.project.source?.kind==='remote')actions.push({id:'project-decisions',label:t('kanban.projectDecisions'),icon:ACTION_ICONS.kanbanView,primary:true,run:run(()=>commands.decisions!(project.project.id))});
            const reason = sessionCreationReason(projects, project.project.id);
            actions.push({id: 'create-session', label: t('workbench.action.newSession'), icon: FILE_BROWSER_ICONS.newSession, iconOnly: false, primary: true,
                disabled: !!reason, disabledReason: reason,
                run: run(() => commands.session(target.kind === 'remote' && target.profileId
                    ? remoteSessionPath(project.path, target.profileId) : folderBrowserPath(project.path)))});
            if (commands.rooms && (path === folderBrowserPath(project.path)
                || target.kind === 'project-conversations' && !target.cursor && !target.recent && target.folder === project.path))
                actions.push({id: 'project-rooms', label: t('workbench.action.newSwarm'), icon: ACTION_ICONS.room, iconOnly: false,
                    run: run(() => commands.rooms!(project.project.id))});
        }
    }
    if ((target.kind === 'project-files' || target.kind === 'files') && node?.type === 'directory') {
        for (const type of ['file', 'directory'] as const) actions.push({id: type === 'file' ? 'create-file' : 'create-folder',
            label: t(type === 'file' ? 'project.createFile' : 'project.createFolder'), icon: FILE_BROWSER_ICONS[type === 'file' ? 'addFile' : 'addFolder'], primary: type === 'file',
            disabled: node.metadata._readOnly === true || node.metadata._disabled === true, run: run(() => commands.entry(path, type))});
    }
    return actions;
}
