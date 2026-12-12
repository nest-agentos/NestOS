import {t} from '@nestos/common';
import type {CellExport, CellSubdirectory, ManagedCell} from '@nestos/app-contracts';

export type DirectoryCommand =
    | {action: 'layout'; layout: string}
    | {action: 'directory'; clear: true}
    | {action: 'directory'; hostPath: string; guestPath: string; readOnly: boolean; subdirectories?: CellSubdirectory[]};

type Layouts = ManagedCell['layouts'];

interface EditableSpec {
    hostPath: string;
    guestPath: string;
    readOnly: boolean;
    subdirectories: CellSubdirectory[];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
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

function uniqueExports(layouts: Layouts) {
    const entries = Object.values(layouts).flat();
    return Array.from(new Map(entries.map(item => [pathKey(item), item])).values());
}

/** Summarizes layout permission changes for preview and confirmation dialogs. */
export function directoryChanges(row: ManagedCell, layout: string) {
    const after = row.layouts[layout] ?? [];
    const changes = uniqueExports({before: row.exports, after}).flatMap(item => {
        const [from, to] = [mode(row.exports, item), mode(after, item)];
        return from === to ? [] : [`${item.hostPath} → ${item.guestPath} (${from} → ${to})`];
    });
    return changes.join('\n');
}

/** Formats a direct directory command into human-readable lines for confirmation. */
export function describeDirectoryCommand(command: Extract<DirectoryCommand, {action: 'directory'}>): string {
    if ('clear' in command) return t('cellsManagement.directoryClearPreview');
    const subs = command.subdirectories ?? [];
    if (!subs.length) {
        return `${command.hostPath} → ${command.guestPath} (${permission({...command})})`;
    }
    return subs.map(item => {
        const ro = command.readOnly || item.readOnly;
        return `${command.hostPath}/${item.path} → ${command.guestPath}/${item.path} (${t(ro ? 'cellsManagement.readOnly' : 'cellsManagement.readWrite')})`;
    }).join('\n');
}

function commonPrefix(paths: string[]): string {
    const split = paths.map(value => value.split('/'));
    const head = split[0] ?? [];
    let end = head.length - 1;
    while (end > 1 && !split.every(parts => parts[end - 1] === head[end - 1])) end--;
    return head.slice(0, Math.max(1, end)).join('/') || '/';
}

function initialSpec(row: ManagedCell): EditableSpec {
    if (!row.exports.length) {
        return {hostPath: row.managedRoots?.[0] ?? '', guestPath: '/workspace/', readOnly: true, subdirectories: []};
    }
    if (row.exports.length === 1) {
        const [only] = row.exports;
        return {hostPath: only.hostPath, guestPath: only.guestPath, readOnly: only.readOnly, subdirectories: []};
    }
    const hostRoot = commonPrefix(row.exports.map(item => item.hostPath));
    const guestRoot = commonPrefix(row.exports.map(item => item.guestPath));
    const strip = (full: string, base: string) => full.slice(base.length).replace(/^\/+/, '');
    return {
        hostPath: hostRoot,
        guestPath: guestRoot,
        readOnly: row.exports.every(item => item.readOnly),
        subdirectories: row.exports.map(item => ({path: strip(item.hostPath, hostRoot), readOnly: item.readOnly})),
    };
}

function renderMappingRow(item: CellExport, extra?: HTMLElement) {
    const row = el('div', undefined, 'cells-dir__row');
    const route = el('div', undefined, 'cells-dir__route');
    route.append(
        el('code', item.hostPath, 'cells-dir__path'),
        el('span', '→', 'cells-dir__arrow'),
        el('code', item.guestPath, 'cells-dir__path'),
    );
    const badge = el('span', permission(item), 'cells-dir__badge');
    badge.dataset.access = item.readOnly ? 'ro' : 'rw';
    const right = el('div', undefined, 'cells-dir__right');
    right.append(badge);
    if (extra) right.append(extra);
    row.append(route, right);
    return row;
}

function accessSelect(readOnly: boolean, ariaLabel: string) {
    const select = el('select');
    select.setAttribute('aria-label', ariaLabel);
    select.add(new Option(t('cellsManagement.readOnly'), 'ro', false, readOnly));
    select.add(new Option(t('cellsManagement.readWrite'), 'rw', false, !readOnly));
    return select;
}

function buildSubdirRow(entry: CellSubdirectory, onRemove: () => void) {
    const line = el('div', undefined, 'cells-dir__subrow');
    const input = el('input');
    input.type = 'text';
    input.value = entry.path;
    input.placeholder = t('cellsManagement.subpathPlaceholder');
    input.required = true;
    const access = accessSelect(entry.readOnly, t('cellsManagement.access'));
    const remove = el('button', t('cellsManagement.removeRow'), 'settings-btn settings-btn--secondary');
    remove.type = 'button';
    remove.onclick = onRemove;
    line.append(input, access, remove);
    return {line, read: (): CellSubdirectory => ({path: input.value.trim(), readOnly: access.value === 'ro'})};
}

function buildDirectoryFields(spec: EditableSpec, roots: string[]) {
    const hostInput = el('input');
    hostInput.type = 'text'; hostInput.required = true; hostInput.value = spec.hostPath;
    hostInput.placeholder = roots[0] ?? '/srv/...';
    const guestInput = el('input');
    guestInput.type = 'text'; guestInput.required = true; guestInput.value = spec.guestPath;
    guestInput.placeholder = '/workspace/project';
    const access = accessSelect(spec.readOnly, t('cellsManagement.access'));
    const fields = el('div', undefined, 'cells-dir__fields');
    fields.append(
        field(t('cellsManagement.hostPath'), hostInput),
        el('span', '→', 'cells-dir__arrow cells-dir__arrow--form'),
        field(t('cellsManagement.guestPath'), guestInput),
        field(t('cellsManagement.access'), access),
    );
    return {fields, hostInput, guestInput, access};
}

function buildSubdirList(initial: CellSubdirectory[]) {
    const container = el('div', undefined, 'cells-dir__subs');
    const rows: Array<{line: HTMLElement; read: () => CellSubdirectory}> = [];
    const add = (entry: CellSubdirectory) => {
        const item = buildSubdirRow(entry, () => {
            const idx = rows.indexOf(item);
            if (idx >= 0) rows.splice(idx, 1);
            item.line.remove();
        });
        rows.push(item);
        container.append(item.line);
    };
    for (const entry of initial) add(entry);
    const read = () => rows.map(item => item.read()).filter(item => item.path.length > 0);
    return {container, add, read};
}

function buildManagedEditor(row: ManagedCell, save: (cmd: DirectoryCommand) => void) {
    const spec = initialSpec(row), roots = row.managedRoots ?? [];
    const form = el('form', undefined, 'cells-dir__form');
    const {fields, hostInput, guestInput, access} = buildDirectoryFields(spec, roots);
    const subs = buildSubdirList(spec.subdirectories);
    const actions = el('div', undefined, 'cells-management__controls');
    const addBtn = el('button', t('cellsManagement.addSubdir'), 'settings-btn settings-btn--secondary');
    addBtn.type = 'button';
    addBtn.onclick = () => subs.add({path: '', readOnly: access.value === 'ro'});
    const submit = el('button', t('cellsManagement.applyDirectory'), 'settings-btn');
    submit.type = 'submit';
    actions.append(addBtn, submit);
    if (row.exports.length) {
        const clear = el('button', t('cellsManagement.clearDirectory'), 'settings-btn settings-btn--secondary');
        clear.type = 'button';
        clear.onclick = () => save({action: 'directory', clear: true});
        actions.append(clear);
    }
    const hint = el('p', t('cellsManagement.managedRootsHint', {roots: roots.join(', ')}), 'cells-vmm__hint');
    form.append(fields, subs.container, actions, hint);
    form.onsubmit = event => {
        event.preventDefault();
        const subdirectories = subs.read();
        save({
            action: 'directory',
            hostPath: hostInput.value.trim(),
            guestPath: guestInput.value.trim(),
            readOnly: access.value === 'ro',
            ...(subdirectories.length ? {subdirectories} : {}),
        });
    };
    return form;
}

function field(labelText: string, control: HTMLElement) {
    const wrap = el('label', undefined, 'cells-dir__field');
    wrap.append(el('span', labelText), control);
    return wrap;
}

function buildLayoutControls(row: ManagedCell, layouts: Layouts, changed: CellExport[], save: (cmd: DirectoryCommand) => void) {
    const current = row.directories[0];
    const select = el('select'), submit = el('button', t('cellsManagement.applyLayout'), 'settings-btn');
    const preview = el('div', undefined, 'cells-management__preview');
    preview.setAttribute('role', 'status');
    for (const [id, entries] of Object.entries(layouts)) {
        const title = changed.map(item => changed.length === 1 ? mode(entries, item)
            : `${item.hostPath} · ${mode(entries, item)}`).join(' / ');
        select.add(new Option(title, id, false, id === current));
    }
    select.setAttribute('aria-label', t('cellsManagement.layout'));
    submit.type = 'button';
    submit.disabled = true;
    submit.onclick = () => save({action: 'layout', layout: select.value});
    select.onchange = () => {
        preview.textContent = select.value === current ? '' : directoryChanges(row, select.value);
        submit.disabled = !preview.textContent;
    };
    const actions = el('div', undefined, 'cells-management__controls');
    actions.append(select, submit);
    return {actions, preview};
}

function policyHelp(row: ManagedCell) {
    const help = el('details');
    help.dataset.cellPanel = row.id + ':policy';
    help.append(
        el('summary', t('cellsManagement.addDirectory')),
        el('p', t('cellsManagement.policyHelp')),
        el('code', '/etc/nestos/firecracker/config.toml · managed_roots'),
    );
    return help;
}

/** Renders intuitive host -> guest directory passthrough rows with CRUD or layout switching. */
export function cellDirectories(row: ManagedCell, save: (cmd: DirectoryCommand) => void) {
    const panel = el('section', undefined, 'cells-management__directories');
    panel.append(el('h4', t('cellsManagement.directories')));
    const canManage = row.configurable && Boolean(row.managedRoots?.length);
    if (canManage) {
        if (row.exports.length) {
            for (const item of row.exports) panel.append(renderMappingRow(item));
        } else {
            panel.append(el('p', t('cellsManagement.noExports'), 'cells-vmm__hint'));
        }
        panel.append(buildManagedEditor(row, save));
        return panel;
    }
    const layouts = available(row), entries = uniqueExports(layouts);
    const changed = entries.filter(item => Object.values(layouts).some(list => mode(list, item) !== mode(row.exports, item)));
    const editor = buildLayoutControls(row, layouts, changed, save);
    for (const item of entries) {
        const inline = changed.length === 1 && changed[0] === item ? editor.actions : undefined;
        panel.append(renderMappingRow(item, inline));
    }
    if (!entries.length) panel.append(el('p', t('cellsManagement.noExports'), 'cells-vmm__hint'));
    if (!changed.length) panel.append(el('p', t('cellsManagement.fixedAccess'), 'cells-vmm__hint'));
    if (changed.length > 1) panel.append(editor.actions);
    panel.append(editor.preview, policyHelp(row));
    return panel;
}
