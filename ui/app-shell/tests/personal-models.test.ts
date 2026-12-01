// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';
import type {CellsIdentityManagement, PersonalModelsManagement} from '@nestos/app-contracts/user-permissions';

let editor: UserManagementEditor | undefined;
afterEach(async () => {await editor?.destroy(); document.body.replaceChildren();});

it('configures a personal key and leaves the password field blank after save and on edit', async () => {
    const personalModels: PersonalModelsManagement = {
        overview: vi.fn(async () => ({ownerId: 'alice', connections: [],
            templates: [{id: 'provider', name: 'Provider', models: [{id: 'model', name: 'Model'}]}]})),
        save: vi.fn(async ({apiKey: _key, ...input}) => ({...input, id: 'personal-test', ready: true})),
        remove: vi.fn(),
    };
    const container = document.createElement('div'); document.body.append(container);
    editor = new UserManagementEditor(container, {personalModels} as unknown as CellsIdentityManagement, {} as never, 'personal-models');
    await editor.render();
    const field = (name: string) => container.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    field('name').value = 'Private';
    field('apiKey').value = 'TEST_API_KEY';
    container.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    await vi.waitFor(() => expect(container.textContent).toContain(t('personalModels.saved')));
    expect(personalModels.save).toHaveBeenCalledWith({id: undefined, name: 'Private', templateId: 'provider', model: 'model', apiKey: 'TEST_API_KEY'});
    expect(field('apiKey').value).toBe('');
    container.querySelector<HTMLButtonElement>('[data-personal-edit]')!.click();
    expect(field('apiKey').value).toBe('');
    expect(field('name').value).toBe('Private');
    expect(personalModels.overview).toHaveBeenCalledOnce();
    expect(container.innerHTML).not.toContain('TEST_API_KEY');
});
