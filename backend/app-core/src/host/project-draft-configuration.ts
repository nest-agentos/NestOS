import type {LocalApplicationServices, ProjectDraftConfiguration} from '@nestos/app-contracts/services';
import {SessionCommand, type RootTargetCatalog} from '@nestos/llm-session/contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import {agentProjectScopes} from '../configuration/agent-project-scope';

const log = createModuleLogger('project-draft');
type Profiles = ProjectDraftConfiguration['profiles'];

async function readProfiles(services: LocalApplicationServices, id: string): Promise<Profiles> {
    const remote = services.projects.remoteMounts;
    const root = remote?.list(id).find(m => m.at === '/' && m.access === 'rw' && m.connectionId && m.serverProjectId);
    if (!root || !remote) return [];
    if (!remote.projectDraftProfiles) throw new FSError('ECAPABILITY', 'Draft profiles unavailable');
    const profiles = await remote.projectDraftProfiles(id, {timeoutMs: 3000});
    return profiles.map(p => ({id: p.id, kind: p.kind, supportsModels: !!p.capabilities.models,
        attachmentKinds: p.capabilities.attachments,
        executorId: 'remote:' + encodeURIComponent(JSON.stringify([root.connectionId, root.serverProjectId, p.id]))}));
}

async function prepare(services: LocalApplicationServices, projectId: string, selected?: string): Promise<ProjectDraftConfiguration> {
    const [projects, catalog, profiles] = await Promise.all([services.projects.list(),
        services.commandBus.execute<RootTargetCatalog>(SessionCommand.ListTargets), readProfiles(services, projectId)]);
    if (!projects.some(item => item.project.id === projectId)) throw new FSError('ENOENT', 'Draft project unavailable');
    const ids = new Set(['default', ...services.agentService.listAgents().map(agent => agent.id),
        ...profiles.map(item => item.executorId), ...catalog.entries.filter(e => e.target.kind === 'agent').map(e => e.target.id)]);
    const scopes = await agentProjectScopes(services.vfs, services.projects).read([...ids]);
    const allowed = [...ids].filter(id => {
        const scope = scopes[id];
        return scope?.kind !== 'selected' || scope.projectIds.includes(projectId);
    });
    const targets = {...catalog, entries: catalog.entries.filter(e => e.target.kind !== 'agent' || allowed.includes(e.target.id))};
    const visible = profiles.filter(p => allowed.includes(p.executorId));
    const profile = selected?.startsWith('remote:') ? visible.find(p => p.executorId === selected) : visible[0];
    const catalogModels = profile?.supportsModels
        ? await services.projects.remoteMounts?.projectModels(projectId, profile.id, {timeoutMs: 3000}).catch(() => undefined) : undefined;
    return {projectId, projects: projects.map(p => ({id: p.project.id, label: p.displayName ?? p.name})), targets, allowed,
        profiles: visible, models: profile && catalogModels ? {executorId: profile.executorId, catalog: catalogModels} : undefined};
}

/** A read-only projection. Execution authorization stays with the submission path. */
export async function readProjectDraftConfiguration(services: LocalApplicationServices, projectId: string, selected?: string) {
    const started = performance.now(), operationId = randomUUID();
    const fields = {operation: 'draft.configuration', stage: 'prepare', operationId};
    try {
        if (typeof projectId !== 'string' || !projectId || selected !== undefined && typeof selected !== 'string')
            throw new FSError('EINVAL', 'Invalid draft configuration request');
        const result = await prepare(services, projectId, selected);
        log.info('draft.configuration', {...fields, result: 'success', count: result.profiles.length,
            durationMs: Math.round(performance.now() - started)});
        return result;
    } catch (error) {
        log.warn('draft.configuration', {...fields, result: 'failure', code: error instanceof FSError ? error.code : 'DRAFT_CONFIG_FAILED',
            durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}
