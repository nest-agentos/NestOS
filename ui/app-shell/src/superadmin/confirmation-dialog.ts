import {t} from '@nestos/common';

/** Keep one card and one delegated action handler when moving between the dock and the dialog. */
export function confirmationDialog(dock: HTMLDetailsElement, restore: () => void) {
    const dialog = document.createElement('dialog'), close = document.createElement('button');
    const slot = document.createElement('div'), label = t('superadmin.confirm.dialogTitle');
    dialog.className = 'superadmin__confirm-dialog';
    dialog.setAttribute('aria-label', label);
    close.type = 'button';
    close.className = 'superadmin__btn';
    close.textContent = t('superadmin.confirm.close');
    close.autofocus = true;
    dialog.append(close, slot);
    dock.append(dialog);
    let selected: string | undefined;
    function dismiss() {
        if (!selected) return;
        selected = undefined;
        if (dialog.open) dialog.close();
        restore();
    }
    close.onclick = dismiss;
    dialog.oncancel = event => {event.preventDefault(); dismiss();};
    dialog.onclose = () => {if (!dialog.open) dismiss();};
    function show(id: string) {
        dock.open = true;
        if (!dock.isConnected || typeof dialog.showModal !== 'function') return;
        selected = id;
        try {if (!dialog.open) dialog.showModal();}
        catch {selected = undefined;}
    }
    return {show, dismiss, slot, current: () => selected};
}
