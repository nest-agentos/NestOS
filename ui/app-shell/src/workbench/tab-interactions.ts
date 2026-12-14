export interface TabMenuAction {
    label: string;
    disabled?: boolean;
    run(): void;
}

export interface FocusSnapshot {
    selector: string;
}

const escapeAttr = (value: string): string =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');

/** Capture a focus selector before full list/bar rerenders so keyboard focus survives. */
export function captureFocus(root: HTMLElement): FocusSnapshot | undefined {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return undefined;
    const action = active.dataset.action;
    if (action) return {selector: `[data-action="${escapeAttr(action)}"]`};
    if (active.tagName === 'SELECT') return {selector: active.closest('nav') ? 'nav select' : '.workbench-tabs__opened-toolbar select'};
    const tab = active.closest<HTMLElement>('[data-tab-id]');
    if (tab?.dataset.tabId) {
        const roleClass = [...active.classList].find(name => name.startsWith('workbench-tabs__'));
        return {selector: `[data-tab-id="${escapeAttr(tab.dataset.tabId)}"]${roleClass ? ` .${roleClass}` : ''}`};
    }
    const row = active.closest<HTMLElement>('[data-opened-id], [data-opened-pin]');
    if (row?.dataset.openedId) {
        const roleClass = [...active.classList].find(name => name.startsWith('workbench-tabs__'));
        const suffix = active.tagName === 'INPUT' ? ' input[type="checkbox"]' : roleClass ? ` .${roleClass}` : '';
        return {selector: `[data-opened-id="${escapeAttr(row.dataset.openedId)}"]${suffix}`};
    }
    if (row?.dataset.openedPin) return {selector: `[data-opened-pin="${escapeAttr(row.dataset.openedPin)}"] .workbench-tabs__opened-label`};
    return undefined;
}

export function restoreFocus(root: HTMLElement, snapshot?: FocusSnapshot): void {
    if (!snapshot) return;
    const target = root.querySelector<HTMLElement>(snapshot.selector);
    if (target && !target.closest('[hidden]')) target.focus({preventScroll: true});
}

let activeMenuClose: (() => void) | undefined;

/** Show a lightweight context menu for a tab header and dismiss on Escape or outside click. */
export function showTabContextMenu(event: MouseEvent, actions: readonly TabMenuAction[]): void {
    event.preventDefault();
    activeMenuClose?.();
    const menu = document.createElement('div');
    menu.className = 'workbench-tab-menu';
    menu.setAttribute('role', 'menu');
    const abort = new AbortController();
    const close = () => {
        abort.abort();
        menu.remove();
        if (activeMenuClose === close) activeMenuClose = undefined;
    };
    activeMenuClose = close;
    for (const item of actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.textContent = item.label;
        button.disabled = !!item.disabled;
        button.onclick = () => { close(); item.run(); };
        menu.append(button);
    }
    document.body.append(menu);
    const width = menu.offsetWidth || 180, height = menu.offsetHeight || 160;
    menu.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8))}px`;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    document.addEventListener('pointerdown', e => { if (!menu.contains(e.target as Node)) close(); }, {capture: true, signal: abort.signal});
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); close(); } }, {signal: abort.signal});
    window.addEventListener('blur', close, {signal: abort.signal});
}

/** Enable ArrowUp/ArrowDown/Enter quick selection inside the opened-windows sheet. */
export function bindOpenedKeyboardNavigation(dialog: HTMLDialogElement, container: HTMLElement): () => void {
    let focused: HTMLElement | undefined;
    const rows = () => [...container.querySelectorAll<HTMLElement>('.workbench-tabs__opened-row:not([hidden])')];
    const mark = (list: HTMLElement[], next: number) => {
        focused?.classList.remove('is-focused');
        focused = list.length ? list[(next + list.length) % list.length] : undefined;
        focused?.classList.add('is-focused');
        focused?.scrollIntoView?.({block: 'nearest'});
    };
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.target instanceof Element && event.target.closest('select')) return;
        if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
        const list = rows(), index = focused ? list.indexOf(focused) : -1;
        if (event.key === 'ArrowDown') {event.preventDefault(); mark(list, index + 1);}
        else if (event.key === 'ArrowUp') {event.preventDefault(); mark(list, index <= 0 ? -1 : index - 1);}
        else if (document.activeElement?.matches('input[type=search]')) {
            const target = list[Math.max(0, index)]?.querySelector<HTMLButtonElement>('.workbench-tabs__opened-label');
            if (target) {event.preventDefault(); target.click();}
        }
    };
    dialog.addEventListener('keydown', onKeyDown);
    return () => {dialog.removeEventListener('keydown', onKeyDown); focused?.classList.remove('is-focused');};
}
