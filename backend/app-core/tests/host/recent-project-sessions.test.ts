import {expect, it} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {bindLocalApplicationServices} from '../../src/host/application-services';
import {readRecentProjectSessions} from '../../src/host/recent-project-sessions';

it.each([undefined, {summaryOnly: true as const}])('merges selected projects by activity and reports unavailable projects (%s)', async options => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    try {
        const [first, second, excluded] = await Promise.all(['First', 'Second', 'Excluded'].map(name => runtime.projects.create(name)));
        for (const [project, title, updatedAt] of [[first, 'Older', 100], [second, 'Newer', 200], [excluded, 'Hidden', 300]] as const) {
            const id = await runtime.projects.sessions.create(title, await runtime.projects.sessionFolder(project));
            await runtime.sessionRepository.updateManifest(id, {updatedAt});
        }
        const result = await readRecentProjectSessions(bindLocalApplicationServices(runtime), [first.project.id, second.project.id, 'missing'], options);
        expect(result.sessions.map(session => session.title)).toEqual(['Newer', 'Older']);
        expect(result.failures).toEqual([{projectId: 'missing', code: 'ENOENT'}]);
    } finally {await runtime.dispose();}
});
