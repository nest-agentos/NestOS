// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {ToolPermissionCommand, type ToolPermissionRow} from '@nestos/llm-tasks/contracts';
import type {ICommandBus} from '@nestos/llm-session/contracts';
import {mountSessionToolPermissions} from './session-tool-permission-menu';

it('renders styled tool permission rows, override count badge, and saves session overrides', async () => {
    const rows: ToolPermissionRow[] = [
        {id: 'Grep', name: 'Grep', permission: null, access: 'read', accessKnown: true, defaultRevision: 0, revision: null},
        {id: 'mcp:s:run', name: 'Server / run', permission: 'ask', access: 'write', accessKnown: false, defaultRevision: 1, override: 'deny', revision: 2},
    ];
    const execute = vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === ToolPermissionCommand.List) return rows;
        if (command === ToolPermissionCommand.Set) return {override: args.permission ?? undefined, revision: 3};
        throw new Error(`Unexpected command ${command}`);
    });
    const root = document.createElement('div');
    const menu = mountSessionToolPermissions(root, {execute} as unknown as ICommandBus, 's1', () => true, vi.fn());
    try {
        const details = root.querySelector<HTMLDetailsElement>('[data-session-tool-permissions]')!;
        expect(details.querySelector('summary')?.className).toContain('llm-chat__menu-action');
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
        await vi.waitFor(() => expect(root.querySelectorAll('.llm-chat__tool-perm-row')).toHaveLength(2));

        const badge = root.querySelector<HTMLElement>('.llm-chat__tool-perm-count')!;
        expect(badge.hidden).toBe(false);
        expect(badge.textContent).toBe('1');

        const selects = root.querySelectorAll<HTMLSelectElement>('.llm-chat__tool-perm-select');
        expect(selects[0].value).toBe('');
        expect(selects[1].value).toBe('deny');
        expect(selects[1].closest('.llm-chat__tool-perm-row')?.classList.contains('llm-chat__tool-perm-row--override')).toBe(true);

        selects[0].value = 'read';
        selects[0].dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(badge.textContent).toBe('2'));
        expect(selects[0].closest('.llm-chat__tool-perm-row')?.classList.contains('llm-chat__tool-perm-row--override')).toBe(true);
        expect(execute).toHaveBeenCalledWith(ToolPermissionCommand.Set, expect.objectContaining({
            sessionId: 's1', toolId: 'Grep', permission: 'read', revision: null,
        }));
    } finally {menu.destroy();}
});
