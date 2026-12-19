import {afterEach, expect, it, vi} from 'vitest';
import {folderBrowserPath, projectConversationsPath} from '@nestos/app-contracts';
import type {WorkbenchTagQuery} from '@nestos/app-contracts/services';
import {MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime, type ApplicationRuntime} from '../src/runtime/create-application-runtime';
import {bindLocalApplicationServices} from '../src/host/application-services';
import {readWorkbenchTags} from '../src/host/workbench-tags';
import {createSessionBrowser} from '../src/session/session-browser';
import {SeqProjectTagStore} from '../src/projects/tags/store';

let app: ApplicationRuntime | undefined;
afterEach(async () => {await app?.dispose(); app = undefined;});
const filters: WorkbenchTagQuery = {query: '', kind: 'session', attentionOnly: 'all', selectedTagId: '@all'};

it('filters older sessions in each project, merges bounded pages and excludes accepted deletions', async () => {
    app = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const appRef = app;
    const [alpha, beta] = await Promise.all([app.projects.create('Alpha'), app.projects.create('Beta')]);
    const nested = await app.sessionRepository.createFolder(alpha.path + '/Investigations');
    const [alphaFolder, betaFolder] = await Promise.all([app.projects.sessionFolder(alpha), app.projects.sessionFolder(beta)]);
    const ids = [];
    for (let index = 0; index < 136; index++) {
        const folder = index > 100 ? nested.path : index % 2 ? alphaFolder : betaFolder;
        const title = index < 18 || index > 69 ? `数字分身 ${index}` : `Other ${index}`;
        const id = await app.sessionRepository.createSession(title, folder);
        ids.push(id);
        await app.sessionRepository.updateManifest(id, {updatedAt: 1000 + Math.floor(index / 2)});
    }
    await app.sessionRepository.requestSessionDeletion(ids[10]!, 'delete-fixture');
    const tags = new SeqProjectTagStore(await app.vfs.openFileSystem('/'));
    await tags.mutate({projectId: beta.project.id, op: 'set', entry: {key: 'session:' + ids[0], kind: 'session',
        path: folderBrowserPath(betaFolder) + '/' + ids[0], title: '数字分身 0', tags: ['Archive review']}});
    const read = (query: WorkbenchTagQuery) => readWorkbenchTags(bindLocalApplicationServices(appRef), appRef.sessionRepository, query, async () => []);
    const summaryPage = vi.spyOn(app.sessionRepository, 'listSummaryPage');
    const unfiltered = await read(filters);
    expect(summaryPage).not.toHaveBeenCalled();
    expect(unfiltered.rows).toHaveLength(50);
    expect(unfiltered.cursor).toEqual(expect.any(String));
    expect(unfiltered.facets?.tags).toContain('Archive review');
    const unfilteredNext = await read({...filters, cursor: unfiltered.cursor});
    expect(unfilteredNext.rows).toHaveLength(50);
    expect(summaryPage).not.toHaveBeenCalled();
    const last = await read({...filters, cursor:unfilteredNext.cursor});
    const all = [...unfiltered.rows,...unfilteredNext.rows,...last.rows];
    expect(all).toHaveLength(135);
    expect(new Set(all.map(row => row.key)).size).toBe(135);
    expect(last.cursor).toBeUndefined();
    expect(new Set([...unfiltered.rows, ...unfilteredNext.rows].map(row => row.key)).size).toBe(100);

    const query = {...filters, query: '数字分身'};
    const first = await read(query);
    const later = await app.projects.create('Added between pages');
    const newerId = await app.sessionRepository.createSession('数字分身 after page one', await app.projects.sessionFolder(later));
    const second = await read({...query, cursor: first.cursor});
    expect(first.rows).toHaveLength(50);
    expect(second.rows).toHaveLength(33);
    expect(second.cursor).toBeUndefined();
    expect(first.failures.concat(second.failures)).toEqual([]);
    const rows = [...first.rows, ...second.rows];
    expect(new Set(rows.map(row => row.key)).size).toBe(83);
    expect(rows).toEqual([...rows].sort((a, b) => b.activityAt - a.activityAt || (a.path < b.path ? -1 : 1)));
    expect(rows.some(row => row.key === 'session:' + ids[10])).toBe(false);
    expect(rows.some(row => row.key === 'session:' + newerId)).toBe(false);
    expect(rows.some(row => row.key === 'session:' + ids[0])).toBe(true);
    expect(summaryPage.mock.calls.every(([, options]) => options.limit === 50 && options.includeParentTitles === false)).toBe(true);
    summaryPage.mockClear();
    expect(await read({...query, selectedTagId: 'tag:archive review'})).toMatchObject({rows: [{key: 'session:' + ids[0]}]});
    expect(await read({...query, selectedTagId: '@all', selectedTagIds: ['@project:' + beta.project.id, 'tag:archive review']})).toMatchObject({rows: [{key: 'session:' + ids[0]}]});
    expect(await read({...query, selectedTagId: '@all', selectedTagIds: ['tag:archive review', 'tag:nonexistent']})).toMatchObject({rows: [{key: 'session:' + ids[0]}]});
    expect(await read({...query, selectedTagId: '@all', selectedTagIds: ['@project:' + alpha.project.id, '@project:' + beta.project.id, 'tag:archive review']})).toMatchObject({rows: [{key: 'session:' + ids[0]}]});
    expect(await read({...query, selectedTagId: '@all', selectedTagIds: ['@project:' + alpha.project.id, 'tag:archive review']})).toMatchObject({rows: []});
    // Tag-filtered queries use the v3 inverted by-tag index without scanning session summary pages
    expect(summaryPage).not.toHaveBeenCalled();
    await expect(read({...query, query: 'changed', cursor: first.cursor})).rejects.toMatchObject({code: 'EINVAL'});
    const docPath = folderBrowserPath(alpha.path) + '/@files/report.md';
    await tags.mutate({projectId: alpha.project.id, op: 'set', entry: {key: 'file:report', kind: 'file', path: docPath,
        title: 'Report', tags: ['Archive review']}});
    const files = await read({...filters, kind: 'file', query: 'review report'});
    expect(files.rows).toMatchObject([{kind: 'file', path: docPath, tags: ['Archive review']}]);
    expect(files.cursor).toBeUndefined();

    const browser = await createSessionBrowser({repository: app.sessionRepository, projects: app.projects, files: app.sessionFiles, kernel: app.kernel.kernel});
    try {
        const root = projectConversationsPath(alpha.path), projectPage = await browser.fs.driver.getChildren(root);
        expect(projectPage.some(node => String(node.metadata.navigationTarget).includes('/folder:Investigations/'))).toBe(true);
        const next = projectPage.find(node => node.metadata.conversationMore);
        expect(next).toBeDefined();
        const tail = await browser.fs.driver.getChildren(String(next!.metadata.navigationTarget));
        expect(tail.some(node => node.metadata.conversationMore)).toBe(false);
    } finally {await browser.dispose();}
}, 20000);

it('counts a nested session family once and reads one level at a time', async () => {
    app = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const runtime = app, project = await runtime.projects.create('Families');
    const folder = await runtime.projects.sessionFolder(project), repo = runtime.sessionRepository;
    const parent = await repo.createSession('Parent', folder);
    const child = await repo.createSession('Child', folder, parent);
    const grandchild = await repo.createSession('Unique descendant', folder, child);
    const path = (id: string) => folderBrowserPath(folder) + '/' + id;
    const read = (query: WorkbenchTagQuery) => readWorkbenchTags(bindLocalApplicationServices(runtime), repo, query, async () => []);
    const children = vi.spyOn(repo, 'listChildSummaries');
    const initial = await read(filters);
    expect(initial.rows.map(row => [row.key, row.hasChildren])).toEqual([['session:' + parent, true]]);
    expect(children).not.toHaveBeenCalled();
    const root = await read({...filters, query: 'unique descendant'});
    expect(root.rows.map(row => [row.key, row.hasChildren])).toEqual([['session:' + parent, true]]);
    const projectId = project.project.id;
    const first = await read({...filters, familyParent: {projectId, path: path(parent)}});
    expect(first.rows.map(row => [row.key, row.hasChildren])).toEqual([['session:' + child, true]]);
    const second = await read({...filters, familyParent: {projectId, path: path(child)}});
    expect(second.rows.map(row => row.key)).toEqual(['session:' + grandchild]);
    expect(children.mock.calls).toEqual([[parent], [child]]);
    await repo.updateManifest(child, {parentSessionId: null});
    expect(await repo.listChildSummaries(parent)).toEqual([]);
    const moved = await repo.listSummaryPage(folder, {limit: 50, rootsOnly: true});
    expect(moved.items).toEqual(expect.arrayContaining([
        expect.objectContaining({id: parent, hasChildren: false}), expect.objectContaining({id: child, hasChildren: true}),
    ]));
    await repo.requestSessionDeletion(grandchild, 'delete-grandchild');
    expect(await repo.listChildSummaries(child)).toEqual([]);
    const afterDeletion = await repo.listSummaryPage(folder, {limit: 50, rootsOnly: true});
    expect(afterDeletion.items).toContainEqual(expect.objectContaining({id: child, hasChildren: false}));
});

it('only projects direct children of an authorized expanded row already read in this page', async () => {
    app = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const runtime = app, repo = runtime.sessionRepository, project = await runtime.projects.create('Branch');
    const projectId = project.project.id, folder = await runtime.projects.sessionFolder(project);
    const parent = await repo.createSession('match parent', folder);
    const child = await repo.createSession('child', folder, parent);
    await repo.createSession('grandchild', folder, child);
    const other = await repo.createSession('match sibling', folder);
    await repo.createSession('another', folder, other);
    const path = (id: string) => folderBrowserPath(folder) + '/' + id;
    const tags = new SeqProjectTagStore(await runtime.vfs.openFileSystem('/'));
    await tags.mutate({projectId, op: 'set', entry: {key: 'session:' + child, kind: 'session', path: path(child), title: 'child', tags: ['Follow up']}});
    const read = (query: WorkbenchTagQuery) => readWorkbenchTags(bindLocalApplicationServices(runtime), repo, query, async () => []);
    const children = vi.spyOn(repo, 'listChildSummaries'), manifest = vi.spyOn(repo, 'getManifest');
    const expandedSessionKey = 'session:' + parent;
    const rootsOnly = await read({...filters, expandedSessionKey});
    expect(rootsOnly.rows.every(row => !row.children)).toBe(true);
    const expanded = await read({...filters, query: 'match', expandedSessionKey});
    const inline = expanded.rows.find(row => row.key === expandedSessionKey)?.children;
    expect(inline).toMatchObject([{key: 'session:' + child, hasChildren: true, tags: ['Follow up']}]);
    expect(inline?.[0].children).toBeUndefined();
    expect(expanded.rows.find(row => row.key === 'session:' + other)?.children).toBeUndefined();
    const excluded = await read({...filters, query: 'match sibling', expandedSessionKey});
    expect(excluded.rows.map(row => row.key)).toEqual(['session:' + other]);
    expect(children).not.toHaveBeenCalled();
    expect(manifest).not.toHaveBeenCalled();
    const lazy = await read({...filters, familyParent: {projectId, path: path(parent)}});
    expect(inline).toEqual(lazy.rows);
});

it('archives and restores local project sessions and filters workbench tags by archived state', async () => {
    app = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const runtime = app, project = await runtime.projects.create('ArchiveTest');
    const folder = await runtime.projects.sessionFolder(project), repo = runtime.sessionRepository;
    const activeId = await repo.createSession('Active Chat', folder);
    const archivedId = await repo.createSession('Archived Chat', folder);
    const childId = await repo.createSession('Archived Child', folder, archivedId);
    const grandchildId = await repo.createSession('Archived Grandchild', folder, childId);
    const read = (query: WorkbenchTagQuery) => readWorkbenchTags(bindLocalApplicationServices(runtime), repo, query, async () => [
        {id: 'room-active', title: 'Active Swarm', updatedAt: 200},
        {id: 'room-archived', title: 'Archived Swarm', updatedAt: 100, archivedAt: 150},
    ]);

    await runtime.projects.sessions.archive(archivedId, true);
    expect((await repo.getManifest(archivedId)).archivedAt).toEqual(expect.any(Number));
    expect((await repo.getManifest(childId)).archivedAt).toEqual(expect.any(Number));
    expect((await repo.getManifest(grandchildId)).archivedAt).toEqual(expect.any(Number));

    const activePage = await read({...filters, kind: 'all'});
    expect(activePage.rows.map(row => row.key)).toContain('session:' + activeId);
    expect(activePage.rows.map(row => row.key)).not.toContain('session:' + archivedId);
    expect(activePage.rows.some(row => row.key.endsWith(':room-active'))).toBe(true);
    expect(activePage.rows.some(row => row.key.endsWith(':room-archived'))).toBe(false);

    const archivedPage = await read({...filters, kind: 'all', archived: true});
    expect(archivedPage.rows.map(row => [row.key, row.archived])).toEqual(expect.arrayContaining([
        ['session:' + archivedId, true],
        [`swarm:${project.project.id}:room-archived`, true],
    ]));
    expect(archivedPage.rows.map(row => row.key)).not.toContain('session:' + activeId);

    await runtime.projects.sessions.archive(archivedId, false);
    expect((await repo.getManifest(archivedId)).archivedAt).toBeUndefined();
    expect((await repo.getManifest(childId)).archivedAt).toBeUndefined();
    expect((await repo.getManifest(grandchildId)).archivedAt).toBeUndefined();
    const restoredPage = await read({...filters, kind: 'session'});
    expect(restoredPage.rows.map(row => row.key)).toEqual(expect.arrayContaining(['session:' + activeId, 'session:' + archivedId]));
});
