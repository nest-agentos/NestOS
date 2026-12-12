import {createDirectoryView as createView, type DirectoryListOptions, type DirectoryViewOptions} from '@nestos/vfs-ui';
import { directoryPresentation, workbenchTimestamp } from './directory-presentation';
import {ACTION_ICONS} from '@nestos/common';

/** Business services stay in the host; the library owns directory rendering. */
export function createDirectoryList(options: DirectoryListOptions): HTMLElement {
    return createDirectoryView(options).element;
}
export function createDirectoryView(options: DirectoryViewOptions) {
    const presentation = directoryPresentation();
    if (options.compactActivity) {
        presentation.columnIcons = {created: ACTION_ICONS.calendarView, modified: ACTION_ICONS.clock};
        presentation.formatTimestamp = date => workbenchTimestamp(date, presentation.locale);
    }
    return createView({...options,
        presentation: {...presentation, ...options.presentation, icons: {...presentation.icons, ...options.presentation?.icons}},
    });
}
