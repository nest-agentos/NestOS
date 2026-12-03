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
    if (active.tagName === 'SELECT') return {selector: 'select'};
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
    let index = -1;
    const rows = () => [...container.querySelectorAll<HTMLElement>('.workbench-tabs__opened-row:not([hidden])')];
    const mark = (next: number) => {
        const list = rows();
        list.forEach(row => row.classList.remove('is-focused'));
        if (!list.length) { index = -1; return; }
        index = ((next % list.length) + list.length) % list.length;
        list[index].classList.add('is-focused');
        list[index].scrollIntoView?.({block: 'nearest'});
    };
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'ArrowDown') { event.preventDefault(); mark(index + 1); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); mark(index <= 0 ? rows().length - 1 : index - 1); }
        else if (event.key === 'Enter' && document.activeElement?.tagName === 'INPUT') {
            const target = rows()[index >= 0 ? index : 0]?.querySelector<HTMLButtonElement>('.workbench-tabs__opened-label');
            if (target) { event.preventDefault(); target.click(); }
        }
    };
    dialog.addEventListener('keydown', onKeyDown);
    return () => { dialog.removeEventListener('keydown', onKeyDown); rows().forEach(row => row.classList.remove('is-focused')); };
}
