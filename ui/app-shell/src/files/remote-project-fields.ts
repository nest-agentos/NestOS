import { remoteConnectionOptions } from './remote-connection-options';
import { remoteDirectoryPicker } from './remote-directory-picker';
import { t } from '@nestos/common';
import type { ProjectService } from '@nestos/app-contracts/services';

export interface RemoteProjectFieldsOptions {
    onPathChange?: (path: string) => void;
    onModeChange?: (remote: boolean) => void;
    onServerChange?: (serverId: string | undefined) => void;
}

/** Project inputs reference connection IDs; display names can change independently. */
export function remoteProjectFields(projects: ProjectService, parent: HTMLElement, local: HTMLElement,
    signal: AbortSignal, options?: RemoteProjectFieldsOptions) {
    let remote = false;
    const switcher = modeSwitcher(value => { setMode(value); });
    parent.append(switcher.element);
    const fields = document.createElement('div'); fields.className = 'project-create__remote'; fields.hidden = true; parent.append(fields);
    const connectionGroup = document.createElement('div'); connectionGroup.className = 'project-create__connection';
    fields.append(connectionGroup);
    const connection = selectField(connectionGroup, 'remote.connection',
        (projects.remoteMounts?.connections() ?? []).filter(item => item.protocol !== 'webdav').map(item => [item.id, item.name]));
    const pathLabel = document.createElement('label'); pathLabel.textContent = t('remote.projectPath');
    const path = document.createElement('input'); path.placeholder = '/alias/project'; path.required = false;
    path.setAttribute('aria-label', t('remote.projectPath')); pathLabel.append(path); fields.append(pathLabel);
    const browser = remoteDirectoryPicker(projects, fields, connection, path, signal, options?.onPathChange);
    const availability = remoteConnectionOptions(projects, connectionGroup, connection, signal, browser.reset, () => {
        browser.clear();
        options?.onServerChange?.(undefined);
    });
    const toggles = document.createElement('div'); toggles.className = 'project-create__options';
    const writable = checkboxField(toggles, 'remote.writable');
    const createDirectory = checkboxField(toggles, 'remote.createDirectory');
    fields.append(toggles);
    const updateCreation = () => {
        const selected = projects.remoteMounts?.connections().find(item => item.id === connection.value);
        createDirectory.disabled = !selected?.projects;
        if (createDirectory.disabled) createDirectory.checked = false;
        options?.onServerChange?.(remote ? selected?.serverId : undefined);
    };
    connection.addEventListener('change', updateCreation, { signal });
    if (connection.value) updateCreation();
    const setMode = (nextRemote: boolean) => {
        if (remote === nextRemote) return;
        remote = nextRemote;
        switcher.setActive(remote);
        fields.hidden = !remote; local.hidden = remote;
        path.required = remote; connection.required = remote;
        if (remote) availability.check(); else availability.cancel();
        options?.onModeChange?.(remote);
    };
    return { isRemote: () => remote, setMode, connection, path, writable, createDirectory };
}

function modeSwitcher(onSelect: (remote: boolean) => void) {
    const group = document.createElement('div');
    group.className = 'project-create__type';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t('remote.projectType'));
    const localBtn = typeButton('local', t('remote.localProject'), true, () => onSelect(false));
    const remoteBtn = typeButton('remote', t('remote.remoteProject'), false, () => onSelect(true));
    group.append(localBtn, remoteBtn);
    return {
        element: group,
        setActive(isRemote: boolean) {
            localBtn.setAttribute('aria-pressed', String(!isRemote));
            remoteBtn.setAttribute('aria-pressed', String(isRemote));
        },
    };
}

function typeButton(kind: 'local' | 'remote', label: string, pressed: boolean, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-create__type-button';
    button.dataset.projectType = kind;
    button.setAttribute('aria-pressed', String(pressed));
    button.textContent = label;
    button.onclick = onClick;
    return button;
}

function selectField(parent: HTMLElement, key: Parameters<typeof t>[0], options: string[][]): HTMLSelectElement {
    const label = document.createElement('label'); label.textContent = t(key);
    const select = document.createElement('select'); select.setAttribute('aria-label', t(key));
    for (const [value, name] of options) { const option = document.createElement('option'); option.value = value; option.textContent = name; select.append(option); }
    label.append(select); parent.append(label); return select;
}

function checkboxField(parent: HTMLElement, key: Parameters<typeof t>[0]): HTMLInputElement {
    const label = document.createElement('label'); label.className = 'project-create__checkbox';
    const input = document.createElement('input'); input.type = 'checkbox';
    const text = document.createElement('span'); text.textContent = t(key);
    label.append(input, text); parent.append(label); return input;
}
