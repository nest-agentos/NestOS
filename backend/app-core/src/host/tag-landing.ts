import {parseSessionRoute, resolveBrowserTarget} from '@nestos/app-contracts';
import type {ApplicationBackend, OpenedApplicationView, OpenViewRequest} from '@nestos/app-contracts/services';
import {FSError} from '@nestos/vfs-core';
import {randomUUID} from '@nestos/common';
import {readSection} from './startup-section';

export async function openTagLanding(backend: ApplicationBackend, {tagLanding, ...request}: OpenViewRequest,
    open: (next: OpenViewRequest) => Promise<OpenedApplicationView>): Promise<OpenedApplicationView> {
    if (tagLanding !== 'list' && tagLanding !== 'first' || request.resourceId || request.workbench.initialSessionId || request.managementSession)
        throw new FSError('EINVAL', 'Invalid workbench landing');
    if (!backend.readWorkbenchTags) return open(request);
    const tags = await readSection(randomUUID(), 'workbench.tags', () => backend.readWorkbenchTags!({
        query: '', kind: 'all', selectedTagId: '@all', selectedTagIds: [], attentionOnly: 'all',
    }));
    const initialTags = tags.value;
    const first = tagLanding === 'first' && initialTags?.rows.find(row => row.kind !== 'directory');
    const next = first && first.kind === 'session' ? sessionRequest(request, first.path) : request;
    const view = await open(next);
    return {...view, initialTags};
}

function sessionRequest(request: OpenViewRequest, path: string): OpenViewRequest {
    try {
        const route = parseSessionRoute(path);
        const target = resolveBrowserTarget(route.path);
        if (target.kind === 'session') return {...request, branch: route.branch, includeFlowInvocations: false,
            workbench: {...request.workbench, initialSessionId: target.sessionId}};
        if (target.kind === 'remote' && target.nativeSessionId) return {...request, resourceId: route.path,
            initialPage: {sidebar: false, composer: target.profileId === 'codex' && !target.archived}};
    } catch { /* The normal resource loader reports malformed targets. */ }
    return request;
}
