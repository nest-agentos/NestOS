import {createModuleLogger} from '@nestos/common';
import { FSError } from '@nestos/vfs-core';
import type { ISessionRepository } from '@nestos/llm-session/contracts';
import type { ProjectService, SessionDraftRequest } from '@nestos/app-contracts/services';
import {assertProjectSessionFolder} from '../superadmin/session-access';

/** Persist the initial input with the identity before publishing a new conversation. */
export async function createSessionDraft(projects: ProjectService, repository: ISessionRepository,
    request: SessionDraftRequest): Promise<string> {
    const source = request.source;
    const folder = source?.projectFolder ?? (source?.sessionId ? (await repository.getManifest(source.sessionId)).folder : undefined);
    const owning = await projects.forFolder(folder);
    if ((source?.projectFolder !== undefined || folder != null) && !owning)
        throw new FSError('ENOENT', 'Source project no longer exists');
    const project = owning ?? await projects.personal();
    assertProjectSessionFolder(project.path);
    const baseFolder = await projects.sessionFolder(project);
    const folderPath = await ensureSubfolder(repository, baseFolder, request.folderSegments);
    if (request.sessionId) return ensureDraft(repository, request, baseFolder, folderPath);
    return repository.createSession(request.title, folderPath, null,
        { branchDrafts: { main: { inputText: request.inputText } } });
}

async function ensureSubfolder(repository: ISessionRepository, baseFolder: string, segments?: readonly string[]): Promise<string> {
    if (!segments?.length) return baseFolder;
    if (segments.length > 8) throw new FSError('EINVAL', 'Folder path too deep');
    let current = baseFolder;
    for (const raw of segments) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (!name || name.length > 96 || name === '.' || name === '..' || /[\\/\0]/.test(name))
            throw new FSError('EINVAL', 'Invalid folder segment');
        current += '/' + name;
        await repository.createFolder(current);
    }
    return current;
}

async function ensureDraft(repository: ISessionRepository, request: SessionDraftRequest, baseFolder: string, folder: string): Promise<string> {
    const id = request.sessionId!, branch = request.branchName ?? 'main', started = Date.now();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(branch))
        throw new FSError('EINVAL', 'Invalid draft identity or branch name');
    await repository.ensureSession(id, request.title, 'web', folder, null);
    const manifest = await repository.getManifest(id);
    const sameProject = manifest.folder === folder || manifest.folder === baseFolder || manifest.folder?.startsWith(baseFolder + '/');
    if (!sameProject) throw new FSError('ECONFLICT', 'Draft belongs to another project');
    if (Object.hasOwn(manifest.branches, branch)) return id;
    if (manifest.rootRoundId !== null) throw new FSError('ECONFLICT', 'Draft already contains history');
    await repository.updateManifest(id, {branches: {...manifest.branches, [branch]: null}, currentBranch: branch, currentHead: null,
        branchMeta: {...manifest.branchMeta, [branch]: {createdAt: Date.now(), createdFrom: 'manual', forkedFromBranch: manifest.currentBranch, branchRootRoundId: ''}},
        uiState: {...manifest.uiState, branchDrafts: {...manifest.uiState?.branchDrafts, [branch]: {inputText: request.inputText, ...(request.inputTarget ? {inputTarget: request.inputTarget} : {})}}}});
    createModuleLogger('session-draft').info('draft.branch', {operationId: id, sessionId: id, stage: 'branch-create', result: 'success', durationMs: Date.now() - started});
    return id;
}
