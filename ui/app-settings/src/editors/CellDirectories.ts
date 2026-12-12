import {t} from '@nestos/common';
import type {CellExport, ManagedCell} from '@nestos/app-contracts';

type Layouts = ManagedCell['layouts'];

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
    const result = document.createElement(tag);
    if (text) result.textContent = text;
    return result;
}

function pathKey(item: CellExport) {
    return JSON.stringify([item.hostPath, item.guestPath]);
}

function permission(item?: CellExport) {
    if (!item) return t('cellsManagement.closed');
    return t(item.readOnly ? 'cellsManagement.readOnly' : 'cellsManagement.readWrite');
}

function mode(entries: CellExport[], item: CellExport) {
    return permission(entries.find(entry => pathKey(entry) === pathKey(item)));
}

function available(row: ManagedCell): Layouts {
    const current = row.directories[0] ?? '';
    const editable = row.configurable && row.directories.length === 1;
    return {...(editable ? row.layouts : {}), [current]: row.exports};
}

function paths(layouts: Layouts) {
    const entries = Object.values(layouts).flat();
    return Array.from(new Map(entries.map(item => [pathKey(item), item])).values());
}

function mapping(item: CellExport, value: HTMLElement) {
    const line = node('div');
    line.className = 'cells-management__mapping';
    const paths = node('div');
    paths.append(node('strong', item.hostPath.split('/').at(-1) || item.hostPath));
    paths.append(node('div', t('cellsManagement.hostPath') + '  ' + item.hostPath));
    paths.append(node('div', t('cellsManagement.guestPath') + '  ' + item.guestPath));
    line.append(paths, value);
    return line;
}

export function directoryChanges(row: ManagedCell, layout: string) {
    const after = row.layouts[layout];
    const changes = paths({before:row.exports, after}).flatMap(item => {
        const [from, to] = [mode(row.exports, item), mode(after, item)];
        return from === to ? [] : [item.hostPath + ' → ' + item.guestPath + '  (' + from + ' → ' + to + ')'];
    });
    return changes.join('\n');
}

function controls(row: ManagedCell, layouts: Layouts, changed: CellExport[], save: (id: string) => void) {
    const current = row.directories[0];
    const select = node('select'), submit = node('button', t('cellsManagement.applyLayout'));
    const preview = node('div');
    preview.setAttribute('role','status');
    preview.className = 'cells-management__preview';
    for (const [id, entries] of Object.entries(layouts)) {
        const title = changed.map(item => changed.length === 1 ? mode(entries, item)
            : item.hostPath + ' · ' + mode(entries, item)).join(' / ');
        select.add(new Option(title, id, false, id === current));
    }
    select.setAttribute('aria-label', changed.length === 1 ? changed[0].hostPath + ' · ' + t('cellsManagement.access')
        : t('cellsManagement.layout'));
    submit.className = 'settings-btn';
    submit.type = 'button';
    submit.onclick = () => save(select.value);
    select.onchange = () => {
        preview.textContent = select.value === current ? '' : directoryChanges(row, select.value);
        submit.disabled = !preview.textContent;
    };
    submit.disabled = true;
    const actions = node('div');
    actions.className = 'cells-management__controls';
    actions.append(select, submit);
    return {actions, preview};
}

function policyHelp(row: ManagedCell) {
    const help = node('details');
    help.dataset.cellPanel = row.id + ':policy';
    help.append(node('summary', t('cellsManagement.addDirectory')));
    help.append(node('p', t('cellsManagement.policyHelp')));
    help.append(node('code', '/etc/nestos/firecracker/config.toml · ' + row.profile),
        node('br'), node('code', '/etc/nestos/firecracker/cells-management.toml · cells.' + row.id));
    return help;
}

export function cellDirectories(row: ManagedCell, save: (id: string) => void) {
    const panel = node('section');
    panel.className = 'cells-management__directories';
    panel.append(node('h4', t('cellsManagement.directories')));
    const layouts = available(row), entries = paths(layouts);
    const changed = entries.filter(item => Object.values(layouts).some(list => mode(list,item) !== mode(row.exports,item)));
    const editor = controls(row, layouts, changed, save);
    for (const item of entries) {
        const state = node('div');
        state.append(node('span', t('cellsManagement.currentAccess') + ' · ' + mode(row.exports,item)));
        if (changed.length === 1 && changed[0] === item) state.append(editor.actions);
        panel.append(mapping(item, state));
    }
    if (!entries.length) panel.append(node('p', t('cellsManagement.noExports')));
    if (!changed.length) panel.append(node('p', t('cellsManagement.fixedAccess')));
    if (changed.length > 1) panel.append(editor.actions);
    panel.append(editor.preview, policyHelp(row));
    return panel;
}
