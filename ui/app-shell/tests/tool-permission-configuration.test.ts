// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import type {ToolboxResources} from '@nestos/app-contracts/services';
import {toolPermissionConfiguration} from '../src/toolbox/tool-permission-configuration';

it('renders read-only notice without form controls for harness-exempt tools', async () => {
    const resources = {
        getToolPermission: vi.fn(async () => ({permission: null, access: 'read' as const, accessKnown: true, exempt: true, defaultRevision: 0})),
        saveToolPermission: vi.fn(),
    } as unknown as ToolboxResources;
    const section = await toolPermissionConfiguration(resources, 'builtin:AskUserQuestion');
    expect(section.tagName).toBe('SECTION');
    expect(section.classList.contains('toolbox-configuration')).toBe(true);
    expect(section.querySelector('select')).toBeNull();
    expect(section.querySelector('button')).toBeNull();
    expect(section.querySelector('.toolbox-permission__badge--exempt')).not.toBeNull();
});

it('defaults to unset, tracks dirty state, and allows saving or clearing default permission', async () => {
    const saveToolPermission = vi.fn(async (_id, value) => ({...value, access: 'write' as const, accessKnown: false, exempt: false, defaultRevision: value.defaultRevision + 1}));
    const resources = {
        getToolPermission: vi.fn(async () => ({permission: null, access: 'write' as const, accessKnown: false, exempt: false, defaultRevision: 0})),
        saveToolPermission,
    } as unknown as ToolboxResources;
    const section = await toolPermissionConfiguration(resources, 'mcp:s:tool');
    const select = section.querySelector<HTMLSelectElement>('select[name="defaultPermission"]')!;
    const save = section.querySelector<HTMLButtonElement>('button')!;
    expect(select.value).toBe('');
    expect(save.disabled).toBe(true);

    select.value = 'read';
    select.dispatchEvent(new Event('change'));
    expect(save.disabled).toBe(false);
    save.click();
    await vi.waitFor(() => expect(saveToolPermission).toHaveBeenCalledWith('mcp:s:tool', {permission: 'read', defaultRevision: 0}, expect.any(String)));
    expect(save.disabled).toBe(true);

    select.value = '';
    select.dispatchEvent(new Event('change'));
    expect(save.disabled).toBe(false);
    save.click();
    await vi.waitFor(() => expect(saveToolPermission).toHaveBeenCalledWith('mcp:s:tool', {permission: null, defaultRevision: 1}, expect.any(String)));
    expect(save.disabled).toBe(true);
});
