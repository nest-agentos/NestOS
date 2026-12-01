// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {CellsIdentityManagement, PersonalModelsManagement, PersonalModelOverview} from '@nestos/app-contracts/user-permissions';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';

const overview: PersonalModelOverview = {
    ownerId: 'owner',
    templates: [{id: 'first', name: 'First', models: [{id: 'a', name: 'A'}]},
        {id: 'second', name: 'Second', models: [{id: 'b', name: 'B'}, {id: 'c', name: 'C'}]}],
    connections: [{id: 'saved', name: 'Saved model', templateId: 'first', model: 'a', ready: true}],
};

async function open(data = overview) {
    const root = document.createElement('div');
    const personalModels = {overview: vi.fn(async () => structuredClone(data)), save: vi.fn(), remove: vi.fn()} satisfies PersonalModelsManagement;
    const editor = new UserManagementEditor(root, {personalModels} as unknown as CellsIdentityManagement, {}, 'personal-models');
    await editor.init(root);
    const field = <T extends HTMLInputElement | HTMLSelectElement>(name: string) => root.querySelector<T>(`[name=${name}]`)!;
    const edit = () => root.querySelector<HTMLButtonElement>('[data-personal-edit=saved]')!.click();
    return {root, service: personalModels, editor, field, edit};
}

it('restores an untouched Personal Models editor with the latest server data', async () => {
    const old = await open();
    expect(old.editor.captureRecovery()).toBeNull();
    old.edit();
    const state = old.editor.captureRecovery();
    expect(state).toMatchObject({editing: {id: 'saved'}, fields: {}});
    const newRow = {...overview.connections[0], name: 'Updated remotely'};
    const next = await open({...overview, connections: [newRow]});
    next.editor.restoreRecovery(state);
    expect(next.field('name').value).toBe('Updated remotely');
    expect(next.root.querySelector('[role=status]')?.textContent).toBe('');
    expect(next.service.save).not.toHaveBeenCalled();
    await Promise.all([old.editor.destroy(), next.editor.destroy()]);
});

it('reads the fresh model list and restores changed fields in memory without saving a key', async () => {
    const old = await open();
    old.edit();
    old.field('name').value = 'Draft model';
    old.field('templateId').value = 'second';
    old.field('templateId').dispatchEvent(new Event('change', {bubbles: true}));
    old.field('model').value = 'c';
    old.field('apiKey').value = 'unsent-fixture-key';
    const state = old.editor.captureRecovery();
    const next = await open({...overview, connections: [...overview.connections, {...overview.connections[0], id: 'new', name: 'New server model'}]});
    next.editor.restoreRecovery(state);
    expect(next.root.textContent).toContain('New server model');
    expect(['name', 'templateId', 'model', 'apiKey'].map(name => next.field(name).value))
        .toEqual(['Draft model', 'second', 'c', 'unsent-fixture-key']);
    expect(next.root.querySelector('[data-personal-cancel]')).not.toBeNull();
    expect(next.service.overview).toHaveBeenCalledOnce();
    expect(next.service.save).not.toHaveBeenCalled();
    await Promise.all([old.editor.destroy(), next.editor.destroy()]);
});

it('preserves a new key alongside the latest name when the name was untouched', async () => {
    const old = await open();
    old.edit();
    old.field('apiKey').value = 'unsent-fixture-key';
    const next = await open({...overview, connections: [{...overview.connections[0], name: 'Fresh name'}]});
    next.editor.restoreRecovery(old.editor.captureRecovery());
    expect(next.field('name').value).toBe('Fresh name');
    expect(next.field('apiKey').value).toBe('unsent-fixture-key');
    expect(next.service.save).not.toHaveBeenCalled();
    await Promise.all([old.editor.destroy(), next.editor.destroy()]);
});
