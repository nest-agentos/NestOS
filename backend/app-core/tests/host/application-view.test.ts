import { expect, it, vi } from 'vitest';
import { MemoryBackend } from '@nestos/vfs-core';
import { createApplicationRuntime } from '../../src/runtime/create-application-runtime';
import { openApplicationView } from '../../src/host/application-view';
import { folderBrowserPath } from '@nestos/app-contracts';

it('gives clients independent bindings over the same persisted application and closes views independently', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', startupMode: 'interactive', digitalTwinAutoStart: false});
    const first = await openApplicationView(runtime), second = await openApplicationView(runtime);
    try {
        const one = await runtime.projects.sessions.create('One', null), two = await runtime.projects.sessions.create('Two', null);
        const openedOne = await first.backend.openSessionView(one), openedTwo = await second.backend.openSessionView(two);
        await openedOne.activate(); await openedTwo.activate();
        expect(first.services.sessionManager.getSnapshot().sessionId).toBe(one);
        expect(second.services.sessionManager.getSnapshot().sessionId).toBe(two);
        expect((await first.services.sessionRepository.getManifest(two)).title).toBe('Two');
        expect(first.close()).toBe(first.close()); await first.close();
        expect(second.services.sessionManager.getSnapshot().sessionId).toBe(two);
        expect((await second.services.projects.sessions.get(one)).title).toBe('One');
    } finally { await first.close(); await second.close(); await runtime.dispose(); }
});

it('reconciles committed draft submissions from browser-owned conversation views', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', startupMode: 'interactive', digitalTwinAutoStart: false});
    const view = await runtime.createView();
    try {
        await runtime.projects.ensureStartup();
        const project = await runtime.projects.personal(), folder = await runtime.projects.sessionFolder(project);
        const draft = await runtime.projects.drafts.open(project.project.id, folder), prepared = await draft.prepare();
        const submission = prepared.submission!;
        await runtime.sessionRepository.writeDocument(prepared.sessionId, `round-${submission.id}.json`, JSON.stringify({
            id: submission.id, sessionId: prepared.sessionId, submission,
            input: [{role: 'user', content: 'Fixture message'}], executions: [{taskId: 'fixture-task', role: 'primary'}],
        }));
        await runtime.sessionRepository.updateManifest(prepared.sessionId, {rootRoundId: submission.id, currentHead: submission.id, branches: {main: submission.id}});
        const promoted = vi.fn(); const release = runtime.projects.drafts.onPromoted(promoted);
        (view.sessionManager as any).registry.eventBus.emitGlobal({type: 'execution_task_projected', payload: {
            sessionId: prepared.sessionId, roundId: submission.id, taskId: 'fixture-task', submission,
        }});
        await vi.waitFor(() => expect(promoted).toHaveBeenCalledOnce());
        const next = await draft.refresh?.(); expect(next?.initialData).toBe(''); release();
    } finally {await view.dispose(); await runtime.dispose();}
});

it('returns the requested project and draft together without binding a Session', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const view = await openApplicationView(runtime);
    try {
        const project = await runtime.projects.personal();
        const route = folderBrowserPath(project.path) + '/@new';
        const read = vi.spyOn(runtime.projects, 'forFolder');
        const open = vi.spyOn(runtime.projects.drafts, 'open');
        const opened = await view.backend.openView({resourceId: route, documents: [], workbench: {initialNavigation: false}});
        expect(opened.conversationWorkbench?.resourceId).toBe(route);
        const draft = opened.conversationWorkbench?.draft;
        expect(draft?.configuration).toMatchObject({projectId: project.project.id, targets: {entries: expect.any(Array)}, profiles: []});
        expect(draft?.configuration?.projects.some(entry => entry.id === project.project.id)).toBe(true);
        expect(draft).toMatchObject({project, folder: project.path + '/@sessions', composer: {id: expect.any(String)}});
        expect(read).toHaveBeenCalledOnce();
        expect(open).toHaveBeenCalledOnce();
        expect(view.services.sessionManager.getSnapshot().sessionId).toBeFalsy();
        await expect(view.backend.openProjectDraft!(folderBrowserPath(project.path + '/missing') + '/@new')).rejects.toMatchObject({code: 'ENOENT'});
        expect(open).toHaveBeenCalledOnce();
        await opened.dispose();
    } finally {await view.close(); await runtime.dispose();}
});
