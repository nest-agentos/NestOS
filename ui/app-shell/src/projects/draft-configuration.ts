import {ENTITY_ICONS, t} from '@nestos/common';
import type {ProjectDraftConfiguration, ProjectFolder, ProjectService} from '@nestos/app-contracts/services';
import type {RemoteAgentControls, SessionDraftControls} from '@nestos/llm-ui-adapter/contracts';
import {sessionCreationReason} from './session-creation-policy';

/** Share the first read with the project picker, but revalidate on later activations. */
export function bindDraftConfiguration(controls: SessionDraftControls, project: ProjectFolder, projects: ProjectService,
    remote: RemoteAgentControls | undefined, initial: ProjectDraftConfiguration | undefined,
    read: (executor?: string) => Promise<ProjectDraftConfiguration>): void {
    let latest = initial?.projectId === project.project.id ? initial : undefined;
    let first = true, pending: Promise<ProjectDraftConfiguration> | undefined;
    const request = (executor?: string) => pending ??= read(executor).then(result => {
        if (result.projectId !== project.project.id) throw new Error(t('toolbox.unavailable'));
        return latest = result;
    }).finally(() => {pending = undefined;});
    if (controls.scope) controls.scope.choices = async () => (latest ?? await request()).projects
        .map(item => ({...item, disabled: !!sessionCreationReason(projects, item.id)}));
    controls.readConfiguration = async executor => {
        const seed = first && latest; first = false;
        const data = seed || await request(executor);
        const mounts = projects.remoteMounts, mount = mounts?.list(project.project.id).find(m => m.at === '/');
        const node = mount?.connectionId && mounts?.connectionName(mount.connectionId);
        const profiles = data.profiles.map(p => ({id: p.executorId, supportsModels: p.supportsModels, attachmentKinds: p.attachmentKinds,
            name: `${node || project.displayName || project.name} · ${p.kind} · ${p.id}`, icon: ENTITY_ICONS.remoteAgent, category: t('harness.remoteAgents')}));
        return {...data, profiles};
    };
    if (remote && projects.remoteMounts) remote.models = async executor => {
        const profile = latest?.profiles.find(item => item.executorId === executor);
        if (!profile?.supportsModels) return {models: []};
        return projects.remoteMounts!.projectModels(project.project.id, profile.id, {timeoutMs: 30000});
    };
}
