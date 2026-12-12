// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {DigitalTwinService} from '@nestos/app-core';
import {sourceConnectionSettings, importConnection} from '../src/configuration/tool-connections';
import {createTwinWorkbench} from '../src/digital-twin';

it('imports authorization fields locally without exposing a saved secret or mutating fields on invalid input', async () => {
    const host = document.createElement('div'); document.body.append(host);
    host.innerHTML = sourceConnectionSettings({types: [{id: 'fixture', name: 'Fixture', description: '', fields: [{name: 'token', label: 'Token', secret: true}]}], connections: []});
    const control = host.querySelector<HTMLInputElement>('[name=connectionImport]')!, token = host.querySelector<HTMLInputElement>('[name=token]')!;
    try {
        Object.defineProperty(control, 'files', {configurable: true, value: [new File(['{"token":"imported-private"}'], 'connection.json')]});
        await importConnection(control); expect(token.value).toBe('imported-private');
        Object.defineProperty(control, 'files', {configurable: true, value: [new File(['{"token":4}'], 'bad.json')]});
        await expect(importConnection(control)).rejects.toThrow(); expect(token.value).toBe('imported-private');
        Object.defineProperty(control, 'files', {configurable: true, value: [new File(['a'.repeat(64 * 1024 + 1)], 'large.json')]});
        await expect(importConnection(control)).rejects.toThrow();
    } finally {host.remove();}
});

it('configures private source connections without rendering stored secrets and preserves drafts on background updates', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const service = new DigitalTwinService({fs: await manager.openFileSystem('/'), reader: {sessions: async () => [], read: vi.fn()},
        extractor: {run: vi.fn(), cancel: vi.fn(), cleanup: vi.fn()}, deleteSession: vi.fn()});
    const save = vi.fn(async () => {});
    service.setSourceConnections({snapshot: async () => ({types: [{id: 'example', name: 'Example source', description: 'Private source',
        fields: [{name: 'token', label: 'Token', secret: true, required: true}]}],
        connections: [{id: 'personal', type: 'example', name: 'My connection', values: {}, configuredSecrets: ['token']}]}), save, remove: vi.fn()});
    const sidebar = document.createElement('aside'), editor = document.createElement('main'); document.body.append(sidebar, editor);
    const view = createTwinWorkbench({service, sidebar, editor, connections: async () => [], selected() {}});
    try {
        await view.start(); await view.openResource('/sources');
        const form = editor.querySelector<HTMLFormElement>('[data-form=sourceConnection][data-id=personal]')!;
        const secret = form.querySelector<HTMLInputElement>('[name=token]')!;
        expect(secret.type).toBe('password'); expect(secret.value).toBe(''); expect(secret.required).toBe(false);
        secret.value = 'new-private-secret'; secret.dispatchEvent(new Event('input', {bubbles: true}));
        await service.addMemory({content: 'Background change'});
        expect(editor.querySelector('[data-form=sourceConnection][data-id=personal]')).toBe(form);
        form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        await vi.waitFor(() => expect(save).toHaveBeenCalledWith({id: 'personal', type: 'example', name: 'My connection', values: {token: 'new-private-secret'}}));
        await vi.waitFor(() => expect(editor.querySelector('[data-form=sourceConnection][data-id=personal]')).not.toBe(form));
        expect(editor.innerHTML).not.toContain('new-private-secret');
    } finally {await view.destroy(); await service.dispose(); await manager.dispose();}
});
