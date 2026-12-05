import {confirmRemoteRemoval} from './remote-session-removal';
import type { NativeSessionCommand } from '@nestos/app-contracts/services';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import {CHAT_ICONS, PROJECT_ACTION_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import {describeErrorReason} from '@nestos/vfs-ui';
import { showNameDialog } from '../files/project-dialog';

const log = createModuleLogger('native-session-menu');
interface Target {folder: string; profileId?: string; nativeSessionId?: string; archived?: boolean}
export function nativeSessionMenu(manageRemoteSession: ApplicationBackend['manageRemoteSession'], target: Target, title: string, capability: unknown, signal: AbortSignal,
    before: () => Promise<void>, changed: (command: NativeSessionCommand, title: string, deletedSessionIds: string[]) => Promise<void>, report: (error: unknown) => void) {
    if (!target.profileId || !target.nativeSessionId) return [];
    const caps = capability as {rename?: boolean; archive?: boolean; unarchive?: boolean; delete?: boolean; archiveDisabled?: boolean; deleteRequiresArchive?: boolean} | undefined;
    const save = async (command: NativeSessionCommand) => {
        await before();
        const result = await manageRemoteSession(target.folder, target.profileId!, target.nativeSessionId!, command, {signal, timeoutMs: 20_000})
            .catch(error => {throw command.kind === 'delete' ? localizeNativeDeletion(error) : error;});
        await changed(command, result.title, result.deletedSessionIds ?? []);
    };
    const rename = () => showNameDialog(t('harness.rename'), t('harness.nativeTitle'), signal, name => save({kind: 'rename', name}), undefined,
        {initialName: title, confirmLabel: t('harness.rename')});
    const archived = !!target.archived;
    const archive = () => {
        const detail = document.createElement('p'); detail.textContent = t(archived ? 'harness.unarchiveEffect' : 'harness.archiveEffect');
        return showNameDialog(t(archived ? 'harness.unarchive' : 'harness.archive'), '', signal,
            () => save({kind: archived ? 'unarchive' : 'archive'}), detail, {hideName: true, confirmLabel: t(archived ? 'harness.unarchive' : 'harness.archive')});
    };
    const remove = () => confirmRemoteRemoval([{id: target.nativeSessionId!, target: {kind: 'remote', ...target}, capability: caps}],
        signal, (_item, command) => save(command));
    return [
        ...(caps?.rename ? [{id: 'native-rename', label: t('harness.rename'), onClick: () => { void rename().catch(report); }}] : []),
        ...(caps?.deleteRequiresArchive ? [{id: 'native-delete', label: t('harness.deleteRequiresArchive'), disabled: true, onClick: () => {}}]
            : caps?.delete || !archived && caps?.archive ? [{id: 'native-delete', label: t('harness.delete'), onClick: () => { void remove().catch(report); }}] : []),
        ...(caps?.archive || caps?.unarchive ? [{id: 'native-archive', label: t(archived ? 'harness.unarchive' : caps.archiveDisabled ? 'harness.archiveUnavailable' : 'harness.archive'), disabled: !archived && caps.archiveDisabled, onClick: () => { void archive().catch(report); }}] : []),
    ];
}

function localizeNativeDeletion(error: unknown): unknown {
    const {code, remoteCode} = (error ?? {}) as {code?: string; remoteCode?: string};
    const label = code === 'NATIVE_SESSION_ARCHIVE_REQUIRED' ? 'harness.deleteRequiresArchive'
        : code === 'EBUSY' || remoteCode === 'EBUSY' ? 'harness.deleteBusy' : undefined;
    return label ? Object.assign(new Error(t(label), {cause: error}), {code}) : error;
}

export function mountNativeSessionActions(container: HTMLElement,
    read: (signal: AbortSignal) => Promise<ReturnType<typeof nativeSessionMenu>>): () => void {
    const menu = container.closest('details');
    if (!menu) return () => {};
    const actions = document.createElement('div'), lifetime = new AbortController();
    actions.hidden = true; container.append(actions);
    let pending = false;
    const update = async () => {
        if (!menu.open || pending) return;
        pending = true;
        const status = document.createElement('div');
        status.setAttribute('role', 'status'); status.textContent = t('status.loading');
        actions.replaceChildren(status); actions.hidden = false;
        try {
            const entries = await readNativeSessionActions(read, lifetime.signal);
            if (lifetime.signal.aborted) return;
            actions.replaceChildren(...entries.filter(entry => entry.id !== 'native-rename').map(entry => nativeActionButton(entry, menu)));
            actions.hidden = actions.childElementCount === 0;
        } catch (error) {
            if (!lifetime.signal.aborted) status.textContent = describeErrorReason(error);
        } finally { pending = false; }
    };
    menu.addEventListener('toggle', update, {signal: lifetime.signal});
    void update();
    return () => {lifetime.abort(); actions.remove();};
}

async function readNativeSessionActions(read: (signal: AbortSignal) => Promise<ReturnType<typeof nativeSessionMenu>>, signal: AbortSignal) {
    const operationId = randomUUID(), started = performance.now();
    const duration = () => Math.round(performance.now() - started);
    try {
        const entries = await read(signal);
        log.info('native.session.actions', {operationId, stage: 'read', result: 'success', count: entries.length, durationMs: duration()});
        return entries;
    } catch (error) {
        const code = (error as {code?: unknown} | null)?.code;
        if (!signal.aborted) log.warn('native.session.actions', {operationId, stage: 'read', result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'NATIVE_ACTIONS_READ_FAILED', durationMs: duration()});
        throw error;
    }
}

function nativeActionButton(entry: ReturnType<typeof nativeSessionMenu>[number], menu: HTMLDetailsElement): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button'; button.dataset.action = entry.id; button.dataset.chatIcon = 'true';
    button.setAttribute('aria-label', entry.label); button.title = entry.label;
    button.innerHTML = entry.id === 'native-delete' ? CHAT_ICONS.delete : PROJECT_ACTION_ICONS.archive;
    button.disabled = 'disabled' in entry && !!entry.disabled;
    button.onclick = () => {menu.open = false; entry.onClick();};
    return button;
}
