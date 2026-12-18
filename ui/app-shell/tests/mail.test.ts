// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '@nestos/app-core';
import {bindApplicationBackend, openApplicationView, restrictApplicationFiles} from '@nestos/app-core/host';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import {appBusMailClient} from '@nestos/app-transport/http';
import {ContentReader} from '@nestos/mdxeditor';
import {createMailModule} from '../src/mail';
import {createMailThreadList} from '../src/mail/thread-list';
import {VFS_DOM_EVENTS} from '@nestos/vfs-ui';
import type {MailClient, MailThread} from '@nestos/mail/contracts';
import {startTestAppBus} from './helpers/http-appbus';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close(); document.body.replaceChildren(); vi.restoreAllMocks();});
it('serves mail through AppBus and keeps list responses free of bodies', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli'});
    cleanup.push(() => runtime.dispose());
    const files = await runtime.vfs.openFileSystem('/home/admin/emails');
    await files.driver.createFile({parentPath: '/', name: 'test.email', content: 'Subject: RPC mail\nFrom: sender@example.test\nContent-Type: text/plain\n\nprivate-body'});
    const appBus = await startTestAppBus(runtime); cleanup.push(() => appBus.close());
    const remote = appBusMailClient(appBus.client);
    const page = await remote.queryMail(); expect(page.total).toBe(1); expect(JSON.stringify(page)).not.toContain('private-body');
    const thread = await remote.readThread({id: page.threads[0].id}); expect(thread.messages[0].body).toBe('private-body');
    await remote.refreshMail(); expect(appBus.requests.map(request => request.method)).toEqual(['GET', 'GET', 'POST']);
    const sidebar = document.createElement('aside'), editor = document.createElement('main'); document.body.append(sidebar, editor);
    const module = createMailModule({client: remote, sidebar, editor, selected: () => {}, scanners: async () => {}}); cleanup.push(() => module.dispose());
    const reader = vi.spyOn(ContentReader.prototype, 'setText');
    await module.workbench.start(); expect(reader).not.toHaveBeenCalled();
    await module.workbench.openResource('/test.email');
    expect(reader).toHaveBeenCalledWith('private-body');
    expect(editor.querySelector('.mdx-content-reader--text')).not.toBeNull();
    expect(editor.querySelector('.mdx-content-view__actions button')).not.toBeNull();
    expect(editor.textContent).toContain('private-body');
});
it('shares an index across view leases and keeps other leases usable after one closes', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); cleanup.push(() => manager.dispose());
    const files = await manager.openFileSystem('/home/admin/emails'); await files.driver.createFile({parentPath: '/', name: 'a.email', content: 'Subject: A\n\nBody'});
    const backend = bindApplicationBackend({vfs: manager, kernel: {kernel: {}}} as LocalApplicationServices);
    const [first, second] = await Promise.all([backend.mailView(), backend.mailView()]); cleanup.push(() => second.dispose()); cleanup.push(() => first.dispose());
    const read = vi.spyOn(files.driver, 'readContent'); await first.queryMail(); read.mockClear();
    await first.dispose(); expect((await second.queryMail()).total).toBe(1); expect(read).not.toHaveBeenCalled();
});

it('rejects the mail capability when the application view excludes its workspace', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli'});
    cleanup.push(() => runtime.dispose());
    const application = await openApplicationView(runtime); cleanup.push(() => application.close());
    const restricted = restrictApplicationFiles(application, ['/home/admin/notes']);
    await expect(restricted.backend.mailView()).rejects.toMatchObject({code: 'EACCES'});
});

it('uses shared navigation to multi-select mail rows without opening or acknowledging them', async () => {
    const first = {id: 'thread-b', subject: 'B'} as MailThread;
    const second = {id: 'thread-a', subject: 'A'} as MailThread;
    const readThread = vi.fn(async () => ({id: second.id, subject: 'A', revision: '1', readSnapshot: 'snapshot', total: 0, offset: 0, messages: []}));
    const confirmThreadRead = vi.fn(async () => {});
    const queryMail = vi.fn<MailClient['queryMail']>(async query => ({threads: query?.page === 2 ? [first] : [first, second],
        sources: [], total: 3, messageCount: 3, page: query?.page ?? 1, pageSize: 2, warnings: []}));
    const client: MailClient = {queryMail, readThread, confirmThreadRead, refreshMail: async () => {},
        dispose: async () => {}};
    const sidebar = document.createElement('aside'), editor = document.createElement('main'); document.body.append(sidebar, editor);
    const module = createMailModule({client, sidebar, editor, selected: vi.fn(), scanners: async () => {}});
    cleanup.push(() => module.dispose());
    await module.workbench.start();
    const rows = () => [...sidebar.querySelectorAll<HTMLElement>('.vfs-node-item[data-item-id]')];
    expect(rows().map(row => row.dataset.itemId)).toEqual([first.id, second.id]);
    sidebar.querySelector<HTMLButtonElement>('[data-action=select-items]')!.click();
    rows()[0]!.querySelector<HTMLElement>('.vfs-node-item__icon')!.click();
    rows()[1]!.querySelector<HTMLInputElement>('[type=checkbox]')!.click();
    expect(sidebar.querySelectorAll('.vfs-node-item__content.is-selected')).toHaveLength(2);
    expect(readThread).not.toHaveBeenCalled();
    expect(confirmThreadRead).not.toHaveBeenCalled();
    expect(sidebar.classList.contains('vfs-sidebar')).toBe(true);
    const pager = sidebar.querySelector('.vfs-pagination')!;
    pager.querySelector<HTMLButtonElement>('button:last-child')!.click();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(sidebar.querySelectorAll('.vfs-node-item__content.is-selected')).toHaveLength(0);
    expect(pager.querySelector<HTMLButtonElement>('button:last-child')!.disabled).toBe(true);
    pager.querySelector<HTMLButtonElement>('button:first-child')!.click();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    rows()[1]!.querySelector<HTMLElement>('.vfs-node-item__title')!.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    await vi.waitFor(() => expect(confirmThreadRead).toHaveBeenCalledExactlyOnceWith({id: second.id, readSnapshot: 'snapshot'}));
    expect(readThread).toHaveBeenCalledOnce();
});

it('tracks actual selection mode and resolves inline mail actions against the latest page only', async () => {
    const host = document.createElement('aside'), open = vi.fn(), activated = vi.fn(), run = vi.fn(async () => {});
    document.body.append(host); host.addEventListener(VFS_DOM_EVENTS.resourceActivated, activated);
    const list = createMailThreadList(host, open, {view: () => 'inbox', available: () => true, run});
    const row = () => host.querySelector<HTMLElement>('[data-item-id="thread"]')!;
    const thread = {id: 'thread', subject: 'Message'} as MailThread;
    try {
        await list.update([thread], '');
        expect(list.toggleSelection?.()).toBe(true);
        const checkbox = () => row().querySelector<HTMLInputElement>('[type=checkbox]')!;
        checkbox().click(); checkbox().click();
        expect(list.toggleSelection?.()).toBe(true);
        list.clearSelection();
        await list.setCurrent(thread.id);
        expect(row().querySelector('.is-active')).not.toBeNull();
        const latest = {...thread, pinned: true};
        await list.update([latest], thread.id);
        row().querySelector<HTMLButtonElement>('[data-inline-action="mail-unpin"]')!.click();
        await vi.waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith('unpin', [latest]));
        expect(open).not.toHaveBeenCalled();
        checkbox().click();
        expect(open).not.toHaveBeenCalled();
        row().querySelector<HTMLElement>('[data-action="select-and-open"]')!.click();
        expect(open).toHaveBeenCalledExactlyOnceWith(thread.id);
        expect(checkbox().checked).toBe(false);
        expect(list.toggleSelection?.()).toBe(true);
        expect(activated).not.toHaveBeenCalled();
    } finally {list.destroy(); host.remove();}
});

it('excludes the opened mail thread from the next selection and its delete targets', async () => {
    const host = document.createElement('aside'), open = vi.fn(), run = vi.fn(async () => {});
    document.body.append(host);
    const list = createMailThreadList(host, open, {view: () => 'inbox', available: () => true, run});
    const threads = ['first', 'next'].map(id => ({id, subject: id} as MailThread));
    try {
        await list.update(threads, '');
        const rows = () => host.querySelectorAll<HTMLElement>('.vfs-node-item[data-item-id]');
        rows()[0]!.querySelector<HTMLElement>('.vfs-node-item__title')!.click();
        await list.setCurrent('first');
        rows()[1]!.querySelector<HTMLElement>('.vfs-node-item__icon')!.click();
        expect(open).toHaveBeenCalledExactlyOnceWith('first');
        expect(rows()[0]!.querySelector<HTMLInputElement>('input')!.checked).toBe(false);
        host.querySelector<HTMLButtonElement>('.vfs-node-list__footer [data-action="mail-delete"]')!.click();
        await vi.waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith('delete', [threads[1]]));
    } finally {list.destroy(); host.remove();}
});

it('focuses the archived download in the shared sidebar and respects later navigation', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli'});
    cleanup.push(() => runtime.dispose());
    const files = await runtime.vfs.openFileSystem('/home/admin/emails');
    for (const name of ['target', 'newer', 'inbox']) {
        await files.driver.createFile({parentPath: '/reddit', name: name + '.email', recursive: true,
            content: 'Subject: ' + name + '\nDate: Fri, 1 Jan ' + (name === 'target' ? 2021 : 2022) + ' 00:00:00 GMT\n\nBody'});
    }
    const bus = await startTestAppBus(runtime);
    cleanup.push(() => bus.close());
    const client = appBusMailClient(bus.client);
    const first = await client.queryMail(), target = first.threads.find(thread => thread.subject === 'target')!;
    const threads = first.threads.filter(thread => thread.subject !== 'inbox').map(({id}) => ({id}));
    await client.setThreadsArchived!({threads, archived: true, operationId: 'archive-test'});
    let finish!: () => void;
    const wait = new Promise<void>(resolve => {finish = resolve;});
    const sidebar = document.createElement('aside'), editor = document.createElement('main');
    document.body.append(sidebar, editor);
    const module = createMailModule({client, sidebar, editor, selected: vi.fn(), scanners: async () => {},
        downloadFromUrl: async () => ({state: 'queued', runId: 'one', wait: () => wait})});
    cleanup.push(() => module.dispose());
    await module.workbench.start();
    await checkDownloadFocus(sidebar, target.id, bus.requests, finish);
});

async function checkDownloadFocus(sidebar: HTMLElement, id: string, requests: unknown[], finish: () => void) {
    const rows = () => [...sidebar.querySelectorAll<HTMLElement>('.vfs-node-item[data-item-id]')];
    const body = () => sidebar.querySelector<HTMLElement>('.vfs-node-list__body')!;
    const view = () => sidebar.querySelector<HTMLElement>('.mail__view-tab[aria-selected=true]')?.dataset.view;
    body().scrollTop = 300;
    sidebar.querySelector<HTMLButtonElement>('[data-action=download-mail]')!.click();
    const form = document.querySelector<HTMLFormElement>('.mail__download-form')!;
    const input = form.querySelector('textarea')!;
    input.value = 'https://old.reddit.com/r/example/comments/TARGET/post/';
    input.dispatchEvent(new Event('input'));
    const before = requests.length, started = performance.now();
    form.requestSubmit();
    await vi.waitFor(() => expect(rows()[0]?.dataset.itemId).toBe(id));
    expect(view()).toBe('archived');
    expect(body().scrollTop).toBe(0);
    expect(rows()).toHaveLength(2);
    console.info(JSON.stringify({operation: 'mail.download.focus', dataSize: 3, temperature: 'warm',
        durationMs: Math.round(performance.now() - started), http: requests.length - before}));
    expect(requests.length - before).toBe(1);
    sidebar.querySelector<HTMLButtonElement>('[data-view=inbox]')!.click();
    await vi.waitFor(() => expect(view()).toBe('inbox'));
    const previous = requests.length;
    finish();
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(previous + 2));
    expect(view()).toBe('inbox');
}
