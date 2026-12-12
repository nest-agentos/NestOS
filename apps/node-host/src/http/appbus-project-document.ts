import {BusError} from '@nestos/appbus/core';
import {afterCommit, type AppBusServerRouter} from '@nestos/appbus/server';
import type {ApplicationRuntime} from '@nestos/app-core';
import {bindLocalApplicationServices, DocumentChatFileView} from '@nestos/app-core/host';
import {workspacePath} from '@nestos/app-contracts';
import type {DocumentChatFile, DocumentChatFileChange} from '@nestos/app-contracts/services';
import type {NestosAppBusContract} from '@nestos/app-transport/http';
import {fileFailure, projectFileTarget} from './appbus-project-files';
import type {AuditPort} from '../logging/audit-log';

export function registerProjectDocumentBus(router: AppBusServerRouter<NestosAppBusContract>,
    runtime: Promise<ApplicationRuntime>, audit?: AuditPort): void {
    router.registerQuery('projectDocumentChat.read', ({path, anchorId, includeResponse}, ctx) =>
        withDocument(runtime, path, 'read', ctx.requestId, audit, file => file.get(anchorId, includeResponse === true)));
    router.registerCommand('projectDocumentChat.change', async ({path, change}, ctx) => {
        const result = await withDocument(runtime, path, 'change', ctx.requestId, audit, file => changeDocument(file, change), ctx.operationId);
        const started = performance.now();
        await afterCommit(async () => (await runtime).events.journal.append('project-document:' + ctx.operationId,
            {type: 'project.document.changed', resourceId: path, operationId: ctx.operationId}), () =>
                audit?.write({event: 'appbus.project.document', operation: 'projectDocumentChat.change', stage: 'journal',
                    requestId: ctx.requestId, operationId: ctx.operationId, result: 'failure', code: 'DOCUMENT_EVENT_APPEND_FAILED',
                    durationMs: performance.now() - started}));
        return result;
    });
    router.registerQuery('projectFiles.resolveSystemPath', async ({projectId, path, operationId}, ctx) => {
        try {return await (await runtime).projects.resolveSystemPath(projectId, path, operationId);}
        catch (error) {
            const failure = fileFailure(error, ctx.requestId), remoteCode = (error as {remoteCode?: string})?.remoteCode;
            const pathCode = remoteCode && /^[A-Z_]{1,80}$/.test(remoteCode) ? remoteCode : undefined;
            throw new BusError({...failure, message: failure.message, details: {...failure.details, pathCode}});
        }
    });
}

async function withDocument<T>(runtime: Promise<ApplicationRuntime>, path: string, stage: string,
    requestId: string, audit: AuditPort | undefined, run: (file: DocumentChatFile) => Promise<T>, operationId?: string): Promise<T> {
    const started = performance.now();
    let failure: BusError | undefined;
    try {
        const target = projectFileTarget(path);
        if (!target || target.path === '/') throw new BusError({code: 'INVALID_ARGUMENT', message: 'A project document is required'});
        const rt = await runtime, owner = await rt.projects.openWorkspaceFileScope(target.folder);
        const file = new DocumentChatFileView(bindLocalApplicationServices(rt), {
            files: owner.fs, path: workspacePath(target.path), projectFolder: target.folder,
        });
        try {return await run(file);}
        finally {
            try {await file.dispose();} finally {
                await owner.dispose().catch(() => audit?.write({event: 'appbus.project.document',
                    operation: 'projectDocumentChat.' + stage, stage: 'release', requestId, operationId,
                    result: 'failure', code: 'DOCUMENT_SCOPE_RELEASE_FAILED', durationMs: performance.now() - started}));
            }
        }
    } catch (error) {failure = fileFailure(error, requestId); throw failure;}
    finally {audit?.write({event: 'appbus.project.document', operation: 'projectDocumentChat.' + stage, stage: 'vfs',
        requestId, operationId, result: failure?.outcome ?? 'success', code: failure && String(failure.details?.fsCode ?? failure.code),
        durationMs: performance.now() - started});}
}

async function changeDocument(file: DocumentChatFile, change: DocumentChatFileChange) {
    switch (change?.kind) {
        case 'create': return file.create(change.anchorId, change.selection, change.prompt);
        case 'reserve': return file.reserve(change.anchorId, change.submissionId);
        case 'prepare': await file.prepare(change.anchorId, change.request); return null;
        case 'bind': return file.bind(change.anchorId, change.request);
        case 'reconcile': await file.reconcile(change.anchorIds); return null;
        default: throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid document chat action'});
    }
}
