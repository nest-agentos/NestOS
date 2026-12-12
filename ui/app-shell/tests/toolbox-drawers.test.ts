// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {ToolboxDrawers, ToolboxInventory} from '@nestos/app-contracts/services';
import type {VFSNodeUI} from '@nestos/vfs-ui';
import {modelDrawers, modelDrawerId, modelDrawerProvider} from '../src/toolbox/model-drawers';
import {invalidConnectionsId} from '../src/toolbox/model-orphans';
import {resourceDrawers} from '../src/toolbox/resource-drawers';

function file(id: string): VFSNodeUI {
    const parentPath = id.slice(0, id.lastIndexOf('/'));
    return {id, type: 'file', kind: 'file', parentId: parentPath, version: '7', resource: {viewId: 'source', path: id},
        metadata: {path: id, parentPath, viewId: 'source', title: id, size: 5, tags: ['tag'], createdAt: 'old', lastModified: 'new',
            custom: {_disabled: true, _readOnly: false, executorLastUsed: 12}},
        content: {format: 'text/plain', data: 'private', summary: 'summary', searchableText: 'terms'},
        headings: [{level: 1, text: 'private', id: 'h', children: []}], presentation: {quickDelete: true, muted: true}};
}

it('isolates provider and invalid drawers from source metadata and keeps canonical children', () => {
    const id = 'A/B', provider = file('/providers/A%2FB'), connection = file('/connections/ok'), invalid = file('/connections/orphan');
    const inventory = {providers: new Map([[id, {id, name: 'A', configured: true, enabled: true}]]), connections: new Map([
        ['ok', {providerId: id, enabled: true, model: 'chat'}], ['orphan', {providerId: 'missing', enabled: true}],
    ]), defaultConnectionId: 'ok'} as ToolboxInventory;
    const groups = modelDrawers([invalid, connection, provider, file('/connections/unknown')], inventory);
    expect(groups.map(group => group.id)).toEqual([modelDrawerId(id), invalidConnectionsId]);
    expect(modelDrawerProvider(groups[0].id)).toBe(id);
    for (const group of groups) {
        expect(group.metadata.path).toBe(group.id);
        expect(group.metadata.viewId).toBeUndefined();
        expect(group.metadata.size).toBeUndefined();
        expect(group.metadata.custom._disabled).toBeUndefined();
        expect(group.presentation).toEqual({layout: 'drawer', titleLayout: 'stacked'});
        expect(group.resource).toBeUndefined();
        expect(group.content).toBeUndefined();
        expect(group.headings).toBeUndefined();
        expect(group.parentId).toBeNull();
    }
    expect(groups[0].metadata.custom.modelDefault).toBe(true);
    expect(groups[0].children?.map(child => child.id)).toEqual([provider.id, connection.id]);
    expect(groups[0].children?.[0].content?.searchableText).toBe('A terms');
    expect(groups[1].children?.[0].resource).toBe(invalid.resource);
    expect(provider.metadata.title).toBe(provider.id);
    expect(provider.content?.searchableText).toBe('terms');
});

it('groups each connection without scanning the full catalog once per provider', () => {
    const providers: ToolboxInventory['providers'] = new Map(), connections: ToolboxInventory['connections'] = new Map();
    const nodes: VFSNodeUI[] = [];
    for (let i = 0; i < 50; i++) {
        const id = String(i);
        providers.set(id, {id, name: id, configured: true, enabled: true});
        connections.set(id, {providerId: id, enabled: true, model: 'chat'});
        nodes.push(file('/providers/' + id), file('/connections/' + id));
    }
    const scans = vi.spyOn(connections, Symbol.iterator), reads = vi.spyOn(connections, 'get');
    const projected = modelDrawers(nodes, {providers, connections} as ToolboxInventory);
    expect(projected.map(group => group.children?.[1].id)).toEqual([...providers.keys()].map(id => '/connections/' + id));
    expect(scans.mock.calls.length).toBeLessThanOrEqual(1);
    expect(reads.mock.calls.length).toBeLessThan(connections.size * 6);
});

it('preserves explicit drawer order through nested resources and ignores missing members', () => {
    const first = file('/agents/first'), second = file('/agents/nested/second');
    const folder: VFSNodeUI = {...file('/agents/nested'), type: 'directory', children: [second]};
    const groups = {snapshot: () => [{id: '/drawers/group', name: 'Group', kind: 'agents', paths: [second.id, '/missing', first.id]}]} as ToolboxDrawers;
    const [drawer] = resourceDrawers([first, folder], groups, 'all');
    expect(drawer.children).toEqual([second, first]);
    expect(drawer.metadata.custom.executorLastUsed).toBe(12);
    expect(drawer.metadata.custom.navigationDescription).toContain(t('toolbox.agents'));
    expect(resourceDrawers([first, folder], groups, 'tools')).toEqual([]);
});
