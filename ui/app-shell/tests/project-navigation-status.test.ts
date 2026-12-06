// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {RemoteProjectStatus} from '@nestos/app-contracts/services';
import {ProjectNavigation} from '../src/projects/ProjectNavigation';

afterEach(() => {document.body.replaceChildren(); vi.restoreAllMocks();});

it('keeps sidebar actions as icons while exposing busy files without disabling new drafts', async () => {
    const project = {path: '/Remote', name: 'Remote', project: {id: 'remote'}}, projectStatus = vi.fn(), createSession = vi.fn();
    let changed: (() => void) | undefined;
    const state: RemoteProjectStatus = {projectId: 'remote', status: 'degraded', problem: 'files-busy', mounts: [
        {mountId: 'root', status: 'online', failure: {id: 'failure', timestamp: 1, operationId: 'probe', module: 'cells',
            operation: 'remote.operation', stage: 'root-probe', result: 'failure', level: 'error', code: 'EBUSY', reason: 'busy'}}]};
    let online = false;
    const mount = {at: '/', access: 'rw', mountId: 'root'};
    const remote = {list: () => [mount], projectOffline: () => false, status: () => 'online', degraded: () => !online,
        onChange: (listener: () => void) => {changed = listener; return () => {};}, projectStatus: vi.fn(async () => state)};
    const navigation = new ProjectNavigation({remoteMounts: remote, navigation: async () => ({project, projects: [project], path: '/', offlineProjectIds: [], pendingDeletions: 0, loadPaths: []})} as never,
        () => undefined, {createProject: vi.fn(), createSession, createChild: vi.fn(), importItems: vi.fn(), exportItems: vi.fn(),
            report: vi.fn(), retryDeletions: vi.fn(), contentChanged: vi.fn(), projectStatus, projectSettings: projectStatus});
    document.body.append(navigation.header);
    try {
        await navigation.sync('/');
        const status = navigation.header.querySelector<HTMLButtonElement>('[data-project-action="settings"]')!;
        const create = navigation.resourceActions.querySelector<HTMLButtonElement>('.workbench-project-navigation__create')!;
        const label = t('diagnostics.projectState', {state: t('remote.state.degraded')});
        expect(status.title).toContain(label);
        expect(status.querySelector('.workbench-icon')).not.toBeNull();
        expect(status.getAttribute('aria-label')).toContain(label);
        expect(remote.projectStatus).not.toHaveBeenCalled();
        expect(create.querySelector('svg')).not.toBeNull();
        expect(create.getAttribute('aria-label')).toBe(t('project.createSession')); expect(create.disabled).toBe(false);
        status.click(); await vi.waitFor(() => expect(projectStatus).toHaveBeenCalledWith('remote'));
        create.click(); await vi.waitFor(() => expect(createSession).toHaveBeenCalledWith('/folder:Remote'));
        online = true; changed?.();
        expect(status.dataset.status).toBe('online');
        expect(create.disabled).toBe(false);
        expect(navigation.context.querySelector('select')?.value).toBe('/folder:Remote');
    } finally {navigation.destroy();}
});
