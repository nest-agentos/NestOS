// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import type { ProjectService } from '@nestos/app-core';
import { FSError } from '@nestos/vfs-core';
import { openProjectFileEditor } from '../src/projects/project-file-editor';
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

it('reloads and saves AppBus text using the current path and last accepted revision', async () => {
    const readContent = vi.fn(), writeContent = vi.fn();
    const projects = {openWorkspace: async () => ({
        initialFile: {node: {type: 'file', size: 7}, readonly: false}, dispose: async () => {},
        fs: {driver: {readContent, writeContent}},
    })} as unknown as ProjectService;
    const factory = vi.fn<Parameters<typeof openProjectFileEditor>[3]['factory']>().mockResolvedValue({} as never);
    const fastRead = vi.fn(async () => ({content: 'server', size: 6, revision: 'v2'}))
        .mockResolvedValueOnce({content: 'initial', size: 7, revision: 'v1'});
    const fastWrite = vi.fn(async () => ({revision: 'saved'}));
    const controller = new AbortController();
    const opened = await openProjectFileEditor(projects, {folder: '/project', path: '/workspace/a.md'}, new ViewLoad(controller.signal), {
        factory, fastRead, fastWrite, recoveryScope: 'project-test', mount: async () => document.createElement('div'),
        showBinary: vi.fn(), deferCleanup() {}, changed() {}, host: {},
    });
    const options = factory.mock.calls[0][1];
    expect(options.initialContent).toBe('initial');
    controller.abort(); // The retained editor remains usable after the opening navigation has ended.
    const host = options.hostContext!;
    await host.reloadContent!('/workspace/b.md', async text => {expect(text).toBe('server'); return false;});
    await host.saveContent!('/workspace/b.md', 'local');
    expect(fastWrite).toHaveBeenLastCalledWith('/workspace/b.md', 'local', 'v1');
    await host.reloadContent!('/workspace/b.md', async () => true);
    await host.saveContent!('/workspace/b.md', 'new edit');
    expect(fastRead).toHaveBeenLastCalledWith('/workspace/b.md');
    expect(fastWrite).toHaveBeenLastCalledWith('/workspace/b.md', 'new edit', 'v2');
    expect(readContent).not.toHaveBeenCalled();
    expect(writeContent).not.toHaveBeenCalled();
    await opened.context.release();
});

it('keeps an exhausted AppBus read failure and releases the workspace without a legacy body read', async () => {
    const readContent = vi.fn(), dispose = vi.fn(async () => {});
    const projects = {openWorkspace: async () => ({dispose, fs: {driver: {readContent}}})} as unknown as ProjectService;
    const failure = Object.assign(new Error('Offline'), {code: 'CONNECTION_LOST', httpStatus: 503, requestId: 'file-read'});
    const mount = vi.fn();
    await expect(openProjectFileEditor(projects, {folder: '/project', path: '/workspace/a.md'}, new ViewLoad(new AbortController().signal), {
        factory: vi.fn(), fastRead: async () => {throw failure;}, mount,
        showBinary: vi.fn(), deferCleanup() {}, changed() {}, host: {},
    })).rejects.toBe(failure);
    expect(dispose).toHaveBeenCalledOnce();
    expect(mount).not.toHaveBeenCalled();
    expect(readContent).not.toHaveBeenCalled();
});
