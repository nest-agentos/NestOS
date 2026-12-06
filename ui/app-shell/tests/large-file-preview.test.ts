// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import type { ProjectService } from '@nestos/app-core';
import { FSError } from '@nestos/vfs-core';
import { openProjectFileEditor } from '../src/projects/project-file-editor';
import {openProjectFileResourceEditor} from '../src/projects/project-file-resource-editor';
import type {ProjectFileAccess, ProjectFileRead} from '@nestos/app-contracts/services';
import { ViewLoad } from '../src/lifecycle/view-load';

it.each([true, false])('opens a read-only bounded preview with known size=%s and never creates a writable editor', async known => {
    const readContent = vi.fn(async (_path, options) => {
        if (!options.length) throw new FSError('EFBIG', 'limit');
        return new TextEncoder().encode('preview text').buffer;
    });
    const dispose = vi.fn(async () => {});
    const projects = { openWorkspace: async () => ({ dispose, fs: { driver: {
        getNode: async () => ({ type: 'file', size: known ? 40 * 1024 * 1024 : undefined }), readContent,
    } } }) } as unknown as ProjectService;
    const mount = document.createElement('div'), factory = vi.fn(), binary = vi.fn();
    const opened = await openProjectFileEditor(projects, { folder: '/remote', path: '/workspace/large.log' }, new ViewLoad(new AbortController().signal), {
        factory, mount: async () => mount, showBinary: binary, deferCleanup() {}, changed() {}, host: {} as never,
    });
    expect(mount.textContent).toContain('仅预览前 256 KiB');
    expect(mount.querySelector('pre')!.textContent).toBe('preview text');
    expect(readContent).toHaveBeenLastCalledWith('/workspace/large.log', expect.objectContaining({ offset: 0, length: 256 * 1024 }));
    expect(readContent).toHaveBeenCalledTimes(known ? 1 : 2);
    expect(factory).not.toHaveBeenCalled(); expect(binary).not.toHaveBeenCalled();
    expect(opened?.editor).toBeUndefined(); opened?.previewCleanup?.(); await opened?.context.release();
    expect(dispose).toHaveBeenCalledOnce();
});

it('does not fetch a large known binary file', async () => {
    const readContent = vi.fn();
    const projects = { openWorkspace: async () => ({ dispose: async () => {}, fs: { driver: {
        getNode: async () => ({ type: 'file', size: 60 * 1024 * 1024 }), readContent,
    } } }) } as unknown as ProjectService;
    const mount = document.createElement('div');
    const opened = await openProjectFileEditor(projects, { folder: '/remote', path: '/workspace/large.pdf' }, new ViewLoad(new AbortController().signal), {
        factory: vi.fn(), mount: async () => mount, showBinary: vi.fn(), deferCleanup() {}, changed() {}, host: {} as never,
    });
    expect(mount.textContent).toContain('60.0 MiB'); expect(mount.textContent).toContain('无法内嵌预览');
    expect(readContent).not.toHaveBeenCalled(); await opened?.context.release();
});

it('uses prepared metadata and releases the source when the selected file has disappeared', async () => {
    const getNode = vi.fn(), readContent = vi.fn(), dispose = vi.fn(async () => {}), factory = vi.fn();
    const openWorkspace = vi.fn(async () => ({initialFile: {node: null, readonly: true}, dispose, fs: {driver: {getNode, readContent}}}));
    await expect(openProjectFileEditor({openWorkspace} as unknown as ProjectService,
        {folder: '/project', path: '/workspace/missing.ts'}, new ViewLoad(new AbortController().signal), {
            factory, mount: vi.fn(), showBinary: vi.fn(), deferCleanup() {}, changed() {}, host: {} as never,
        })).rejects.toMatchObject({code: 'ENOENT'});
    expect(openWorkspace).toHaveBeenCalledWith('/project', {initialPath: '/workspace/missing.ts'});
    expect(getNode).not.toHaveBeenCalled(); expect(readContent).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled(); expect(dispose).toHaveBeenCalledOnce();
});

const route = (file: string) => '/folder:project/@files' + file.slice('/workspace'.length);
type TextFile = Extract<ProjectFileRead, {kind:'text'}>;
const textFile = (path: string, content: string, revision: string): TextFile => ({
    kind: 'text', path, content, revision, readonly: false, assetSupport: false,
    node: {path, name: 'a.md', parentPath: '/folder:project/@files', type: 'file', size: content.length,
        createdAt: 0, modifiedAt: 0, version: 1, tags: [], metadata: {}},
});
function resourceEditor(files: Pick<ProjectFileAccess, 'read' | 'write'>) {
    const factory = vi.fn<Parameters<typeof openProjectFileEditor>[3]['factory']>().mockResolvedValue({} as never);
    const mount = vi.fn(async () => document.createElement('div'));
    return {factory, mount, opened: openProjectFileResourceEditor(files as ProjectFileAccess, '/workspace/a.md',
        new ViewLoad(new AbortController().signal), {factory, route, recoveryScope: async () => 'project-test', mount,
            showBinary: vi.fn(), deferCleanup() {}, changed() {}, host: {}})};
}

it('loads text and revision with one request and accepts a reload revision only when the editor accepts the content', async () => {
    const path = route('/workspace/a.md');
    const read = vi.fn(async () => textFile(path, 'server', 'v2')).mockResolvedValueOnce(textFile(path, 'initial', 'v1'));
    const write = vi.fn(async () => ({revision: 'saved'}));
    const {opened, factory} = resourceEditor({read, write});
    await opened;
    expect(read).toHaveBeenCalledExactlyOnceWith(path, expect.any(AbortSignal), undefined);
    expect(factory.mock.calls[0][1]).toMatchObject({initialContent: 'initial', fileResource: {stat: expect.any(Function)}});
    const host = factory.mock.calls[0][1].hostContext!;
    await host.reloadContent!('/workspace/a.md', async text => {expect(text).toBe('server'); return false;});
    await host.saveContent!('/workspace/a.md', 'local');
    expect(write).toHaveBeenLastCalledWith(path, 'local', 'v1', expect.any(String), undefined);
    await host.reloadContent!('/workspace/a.md', async () => true);
    await host.saveContent!('/workspace/a.md', 'new edit');
    expect(write).toHaveBeenLastCalledWith(path, 'new edit', 'v2', expect.any(String), undefined);
});

it('recovers the original save receipt and validates the new path before saving after a rename', async () => {
    const source = route('/workspace/a.md'), target = route('/workspace/b.md');
    const read = vi.fn(async () => textFile(target, 'first edit', 'new-path')).mockResolvedValueOnce(textFile(source, 'initial', 'v1'));
    const timeout = Object.assign(new Error('Network lost'), {outcome: 'unknown'});
    const write = vi.fn(async () => ({revision: 'saved'})).mockRejectedValueOnce(timeout);
    const {opened, factory} = resourceEditor({read, write});
    await opened;
    const host = factory.mock.calls[0][1].hostContext!;
    await expect(host.saveContent!('/workspace/a.md', 'first edit')).rejects.toMatchObject({outcome: 'unknown'});
    await host.saveContent!('/workspace/b.md', 'second edit');
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(read).toHaveBeenLastCalledWith(target, expect.any(AbortSignal), undefined);
    expect(write).toHaveBeenLastCalledWith(target, 'second edit', 'new-path', expect.any(String), undefined);
});

it('keeps an exhausted AppBus read failure before mounting', async () => {
    const failure = Object.assign(new Error('Offline'), {code: 'CONNECTION_LOST', httpStatus: 503, requestId: 'file-read'});
    const write = vi.fn();
    const {opened, mount} = resourceEditor({read: async () => {throw failure;}, write});
    await expect(opened).rejects.toBe(failure);
    expect(mount).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
});
