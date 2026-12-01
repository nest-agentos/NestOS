// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '@nestos/common';
import type { ProjectService } from '@nestos/app-contracts/services';
import { showProjectDialog } from '../src/files/project-dialog';
import { deriveAsciiProjectId, deriveProjectNameFromPath } from '../src/files/project-create-helpers';

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

function submit() { document.querySelector<HTMLFormElement>('dialog form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }
function cancel() { document.querySelector<HTMLDialogElement>('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })); }

it('opens local project creation immediately without loading project groups', async () => {
    const navigationFolders = vi.fn(), create = vi.fn(async () => ({ path: '/MyApp' }));
    const projects = { navigationFolders, canSelectDirectory: false, create } as unknown as ProjectService;
    const controller = new AbortController(), created = vi.fn(async () => {});
    const closed = showProjectDialog(projects, null, controller.signal, created);

    expect(document.querySelector('dialog[open]')).not.toBeNull();
    expect(navigationFolders).not.toHaveBeenCalled();
    expect(document.querySelector('select')).toBeNull();

    const nameInput = document.querySelector<HTMLInputElement>('input[name="projectName"]')!;
    nameInput.value = 'My App';
    nameInput.dispatchEvent(new Event('input'));
    expect(document.querySelector('.project-create__id-summary')!.textContent).toBe(t('project.idAutoPreview', { id: 'my-app' }));

    submit();
    await closed;
    expect(create).toHaveBeenCalledWith('My App', null, undefined, undefined);
    expect(created).toHaveBeenCalledWith('/MyApp');
});

it('prioritizes local/remote switch, auto-fills name from remote path, and preserves manual edits', async () => {
    const browseDirectories = vi.fn(async (_id: string, dir: string) => ({
        paths: dir === '/' ? ['/docs/nestos-web', '/docs/api-server'] : [],
        nextCursor: null,
    }));
    const createRemote = vi.fn(async () => ({ path: '/nestos-web' }));
    const projects = {
        canSelectDirectory: false,
        create: vi.fn(),
        createRemote,
        remoteMounts: {
            connections: () => [{ id: 'srv-1', serverId: 'dev_node', name: 'Dev Server', projects: true }],
            browseDirectories,
        },
    } as unknown as ProjectService;
    const controller = new AbortController(), created = vi.fn(async () => {});
    const closed = showProjectDialog(projects, null, controller.signal, created);

    const form = document.querySelector<HTMLFormElement>('dialog form')!;
    expect(form.firstElementChild?.classList.contains('project-create__type')).toBe(true);
    const remoteBtn = form.querySelector<HTMLButtonElement>('button[data-project-type="remote"]')!;
    remoteBtn.click();

    await vi.waitFor(() => expect(form.textContent).toContain('/docs/nestos-web'));
    const dirBtn = Array.from(form.querySelectorAll<HTMLButtonElement>('.remote-directory__list button'))
        .find(button => button.textContent === '/docs/nestos-web')!;
    dirBtn.click();

    const nameInput = form.querySelector<HTMLInputElement>('input[name="projectName"]')!;
    expect(nameInput.value).toBe('nestos-web');
    expect(form.querySelector('.project-create__id-summary')!.textContent).toBe(t('project.idAutoPreview', { id: 'dev_node-nestos-web' }));

    // Manual edit should not be overwritten by later path edits.
    nameInput.value = 'Custom Web';
    nameInput.dispatchEvent(new Event('input'));
    const pathInput = form.querySelector<HTMLInputElement>(`input[aria-label="${t('remote.projectPath')}"]`)!;
    pathInput.value = '/docs/api-server';
    pathInput.dispatchEvent(new Event('input'));
    expect(nameInput.value).toBe('Custom Web');
    expect(form.querySelector('.project-create__id-summary')!.textContent).toBe(t('project.idAutoPreview', { id: 'dev_node-custom-web' }));

    submit();
    await closed;
    expect(createRemote).toHaveBeenCalledWith('Custom Web', null, 'srv-1', '/docs/api-server', 'ro',
        expect.objectContaining({ createDirectory: false, projectId: undefined }));
    expect(created).toHaveBeenCalledWith('/nestos-web');
});

it('suggests optional custom ID for non-ASCII names and submits custom ID when provided', async () => {
    const create = vi.fn(async () => ({ path: '/知识库' }));
    const projects = { canSelectDirectory: false, create } as unknown as ProjectService;
    const closed = showProjectDialog(projects, null, new AbortController().signal, vi.fn(async () => {}));

    const nameInput = document.querySelector<HTMLInputElement>('input[name="projectName"]')!;
    nameInput.value = '知识库';
    nameInput.dispatchEvent(new Event('input'));
    expect(document.querySelector('.project-create__id-summary')!.textContent).toBe(t('project.idSuggestCustom'));

    const idInput = document.querySelector<HTMLInputElement>('input[name="projectId"]')!;
    idInput.value = 'knowledge-base';
    idInput.dispatchEvent(new Event('input'));
    expect(document.querySelector('.project-create__id-summary')!.textContent).toBe(t('project.idCustomPreview', { id: 'knowledge-base' }));

    submit();
    await closed;
    expect(create).toHaveBeenCalledWith('知识库', null, undefined, 'knowledge-base');
});

it('auto-fills name when picking a local directory and keeps draft on submit failure', async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error('Project already exists'));
    const chooseDirectory = vi.fn(async () => '/home/user/workspace/demo-app');
    const projects = { canSelectDirectory: true, chooseDirectory, create } as unknown as ProjectService;
    const closed = showProjectDialog(projects, null, new AbortController().signal, vi.fn(async () => {}));

    document.querySelector<HTMLButtonElement>('.project-create__directory-button')!.click();
    const nameInput = document.querySelector<HTMLInputElement>('input[name="projectName"]')!;
    await vi.waitFor(() => expect(nameInput.value).toBe('demo-app'));

    submit();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toContain('Project already exists'));
    expect(nameInput.value).toBe('demo-app');
    cancel();
    await closed;
});

it('derives path names and ASCII project IDs accurately', () => {
    expect(deriveProjectNameFromPath('/docs/project-a/')).toBe('project-a');
    expect(deriveProjectNameFromPath('host:/home/li/my_repo')).toBe('my_repo');
    expect(deriveProjectNameFromPath('/')).toBe('');

    expect(deriveAsciiProjectId('NestOS Web 2')).toBe('nestos-web-2');
    expect(deriveAsciiProjectId('x1')).toBe('x1');
    expect(deriveAsciiProjectId('知识库')).toBeNull();
    expect(deriveAsciiProjectId('知识库 v2')).toBeNull();
    expect(deriveAsciiProjectId('550e8400-e29b-41d4-a716-446655440000')).toBeNull();
});
