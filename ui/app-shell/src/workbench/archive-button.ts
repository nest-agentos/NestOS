import {ACTION_ICONS, t} from '@nestos/common';
import {navigationButton} from '@nestos/ui-common/navigation';

export function archiveButton(archived: boolean, apply: () => Promise<void>, report?: (error: unknown) => void): HTMLButtonElement {
    const action = archived ? 'unarchive' : 'archive';
    const button = navigationButton({
        icon: ACTION_ICONS[action],
        label: t(archived ? 'workbench.tags.unarchive' : 'workbench.tags.archive'),
        run: button => {
            if (button.disabled) return;
            button.disabled = true;
            void apply().catch(error => report?.(error)).finally(() => {button.disabled = false;});
        },
    });
    button.className = 'workbench-tag-row__archive';
    button.dataset.action = action;
    return button;
}
