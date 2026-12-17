import {workspaceRoot} from '@nestos/app-contracts';
import {studyDraftStore} from '../persistence/study-draft-store';
import type {AppOptions, StudyCreationOptions, WorkspaceConfig} from '../types';
import {studyGeneration} from './study-generation';
import {loadStudyPrompts} from './study-prompts';
import {studySources} from './study-sources';

type Host = Pick<AppOptions, 'services' | 'backend' | 'studyGeneration'>;

export function studyWorkspace({services, backend, studyGeneration: custom}: Host, config: WorkspaceConfig,
    workspaces: WorkspaceConfig[], bindExplanation: StudyCreationOptions['bindExplanation']): StudyCreationOptions {
    const sources = workspaces.filter(workspace => workspace.mentionAble || workspace.workspaceName === 'notes')
        .map(({workspaceName, title, files}) => ({
            id: workspaceName, label: title || workspaceName,
            files: async () => files?.fs ?? services.vfs.openFileSystem(workspaceRoot(workspaceName)),
        }));
    return {
        bindExplanation, recovery: studyDraftStore(config.elementId),
        ...studyGeneration(backend, services.sessionRepository), sources: studySources(services, sources),
        ...(config.plugins?.includes('cloze:cloze') && !custom?.prompts ? {loadPrompts: () => loadStudyPrompts(backend)} : {}),
        ...custom,
    };
}
