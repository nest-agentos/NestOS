// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { RecoverySettingsEditor } from '../../app-settings/src/editors/RecoverySettingsEditor';
import type { InitialFilesPort } from '../../app-settings/src/editors/initial-files';
import type { RoomRecoveryPort } from '../../app-settings/src/editors/room-recovery';
import type { RoomSettings } from '@nestos/app-contracts/services';
import { t } from '@nestos/common';

const editors: RecoverySettingsEditor[] = [];
afterEach(async () => { for (const editor of editors.splice(0)) await editor.destroy(); document.body.replaceChildren(); vi.restoreAllMocks(); });
async function fixture(roomRecovery?: RoomRecoveryPort) {
    const entries = [{ id: 'note', group: 'notes' as const, name: 'demo.md', path: '/demo.md', exists: false }];
    const port: InitialFilesPort = { list: vi.fn(async () => entries), restore: vi.fn(async ids => {
        entries[0].exists = true; return ids.map(id => ({ id, status: 'restored' as const }));
    }) };
    const items = [{ type: 'agent' as const, id: 'one', name: 'One', status: 'modified' as const },
        { type: 'connection' as const, id: 'two', name: 'Two', status: 'ok' as const },
        { type: 'provider' as const, id: 'three', name: 'Three', status: 'modified' as const }];
    const service = { getRestorableItems: vi.fn(async () => items), restoreItem: vi.fn(async () => {}), resetAllDefaults: vi.fn(async () => {}) };
    const container = document.createElement('div'); document.body.append(container);
    const editor = new RecoverySettingsEditor(container, service as never, {} as never, undefined, port, roomRecovery);
    editors.push(editor); await editor.render(); return { editor, container, port, service };
}

it('loads swarm recovery on demand, compares settings, and submits only after confirmation', async () => {
    const previous: RoomSettings = {title: 'Review room', rules: 'Check the source', members: [{alias: 'checker', instructions: '',
        target: {kind: 'connection', id: 'missing'}}], maxTurns: 5, tokenBudget: 20_000};
    const current = {...previous, rules: 'Current instructions'};
    const serve: RoomRecoveryPort['roomRecovery'] = async request => {
        if (request.kind === 'projects') return {kind: 'projects', projects: [{id: 'work', name: 'Work'}]};
        if (request.kind === 'rooms') return {kind: 'rooms', rooms: [{id: 'room', title: current.title}]};
        return {kind: 'settings', revision: 2, busy: false, versions: [{id: 'revision-1', createdAt: 1}], ...(request.versionId && {
            comparison: {current, previous, unavailableMembers: ['checker'], targets: []},
        })};
    };
    const roomRecovery = vi.fn(serve), changeRoomRecovery = vi.fn(async () => ({revision: 3}));
    const {container} = await fixture({roomRecovery, changeRoomRecovery});
    const section = container.querySelector('[data-room-recovery]')!;
    expect(roomRecovery).not.toHaveBeenCalled();
    section.querySelector('details')!.open = true;
    const select = async (name: string, value: string) => {
        const select = section.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
        await vi.waitFor(() => expect(select.disabled).toBe(false));
        select.value = value;
        select.dispatchEvent(new Event('change', {bubbles: true}));
    };
    await select('project', 'work'); await select('room', 'room'); await select('version', 'revision-1');
    await vi.waitFor(() => expect(section.querySelector('table')?.textContent).toContain(previous.rules));
    expect(section.textContent).toContain(t('roomRecovery.unavailableMembers', {members: 'checker'}));
    expect(roomRecovery).toHaveBeenCalledTimes(4);
    click(section, '[data-restore]');
    expect(changeRoomRecovery).not.toHaveBeenCalled();
    await confirm();
    expect(changeRoomRecovery).toHaveBeenCalledWith(expect.objectContaining({kind: 'restore', projectId: 'work',
        roomId: 'room', revision: 2, versionId: 'revision-1'}));
});
function click(container: ParentNode, selector: string) { container.querySelector<HTMLElement>(selector)!.click(); }
async function confirm() { click(document, '.settings-modal-confirm'); await vi.waitFor(() => expect(document.querySelector('.settings-modal')).toBeNull()); }

it('uses one page action for selected files and configurations, without fetching on selection', async () => {
    const { container, editor, service, port } = await fixture();
    expect(container.querySelector('[data-initial-restore]')).toBeNull();
    expect(container.querySelector('[data-initial-refresh]')).toBeNull();
    expect(container.querySelector('#btn-batch-restore')!.textContent).toBe(t('recovery.restoreSelected', { count: 0 }));
    expect(container.querySelector<HTMLButtonElement>('#btn-batch-restore')!.disabled).toBe(true);
    click(container, '.chk-select-all');
    expect(service.getRestorableItems).toHaveBeenCalledOnce(); expect(port.list).toHaveBeenCalledOnce();
    expect(container.querySelector<HTMLInputElement>('.chk-item')!.checked).toBe(true);
    expect(container.querySelector('.chk-item[value="connection:two"]')).toBeNull();
    expect(container.querySelector('[data-recovery-group=provider]')).toBeNull();
    expect(container.querySelector('[data-recovery-group=connection]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[data-initial-group=notes]')!.checked).toBe(false);
    click(container, '[data-initial-group=notes]');
    expect(editor.captureRecovery()).toBeNull();
    expect(container.querySelector('#btn-batch-restore')!.textContent).toBe(t('recovery.restoreSelected', { count: 2 }));
    click(container, '#btn-batch-restore');
    expect(document.querySelector('.settings-modal__body')!.textContent).toContain(t('recovery.confirmSelection', { files: 1, configurations: 1 }));
    expect(document.querySelector('.settings-modal__body')!.textContent).toContain(t('recovery.configurationHelp'));
    await confirm();
    expect(port.restore).toHaveBeenCalledWith(['note']); expect(service.restoreItem).toHaveBeenCalledWith('agent', 'one');
    expect(service.resetAllDefaults).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('.chk-item')!.checked).toBe(false);
    expect(container.querySelector('[role=status]')!.textContent).toContain(t('initialFiles.restored'));
});

it('refreshes every group while retaining selection and expanded files', async () => {
    const { container, service, port } = await fixture();
    click(container, '.chk-item'); const details = container.querySelector('details')!; details.open = true;
    container.querySelector<HTMLDetailsElement>('[data-recovery-group=agent]')!.open = false;
    click(container, '[data-initial-group=notes]'); click(container, '#btn-refresh-recovery');
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('#btn-refresh-recovery')!.disabled).toBe(false));
    expect(service.getRestorableItems).toHaveBeenCalledTimes(2); expect(port.list).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLInputElement>('.chk-item')!.checked).toBe(true);
    expect(container.querySelector<HTMLInputElement>('[data-initial-id]')!.checked).toBe(true);
    expect(container.querySelector('details')!.open).toBe(true);
    expect(container.querySelector<HTMLDetailsElement>('[data-recovery-group=agent]')!.open).toBe(false);
    expect(port.restore).not.toHaveBeenCalled(); expect(service.restoreItem).not.toHaveBeenCalled();
});

it('retains failed configurations for retry and locks every selection while restoring', async () => {
    const { container, service, port } = await fixture();
    let finish!: () => void; const pending = new Promise<void>(resolve => { finish = resolve; });
    service.restoreItem.mockImplementationOnce(async () => { await pending; throw new Error('write denied'); });
    click(container, '.chk-item'); click(container, '#btn-batch-restore'); click(document, '.settings-modal-confirm');
    await vi.waitFor(() => expect(service.restoreItem).toHaveBeenCalledOnce());
    expect([...container.querySelectorAll<HTMLInputElement>('input')].every(input => input.disabled)).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('#btn-reset-all')!.disabled).toBe(true);
    finish(); await vi.waitFor(() => expect(document.querySelector('.settings-modal')).toBeNull());
    expect(container.querySelector<HTMLInputElement>('.chk-item')!.checked).toBe(true);
    expect(container.querySelector<HTMLInputElement>('.chk-item')!.disabled).toBe(false);
    expect(port.restore).not.toHaveBeenCalled();
    expect(document.querySelector('.settings-toast--warning')!.textContent).toContain(t('recovery.partialFailure', { count: 1 }));
});

it('keeps full configuration reset independent from file restoration', async () => {
    const { container, service, port } = await fixture();
    click(container, '#btn-reset-all');
    expect(document.querySelector('.settings-modal__body')!.textContent).toContain(t('recovery.resetHelp'));
    await confirm();
    expect(service.resetAllDefaults).not.toHaveBeenCalled(); expect(port.restore).not.toHaveBeenCalled();
    expect(service.restoreItem).toHaveBeenCalledOnce();
    expect(service.restoreItem).toHaveBeenCalledWith('agent', 'one');
});
