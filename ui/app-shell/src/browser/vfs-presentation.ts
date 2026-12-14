import { ACTION_ICONS, PROJECT_ACTION_ICONS, FILE_BROWSER_ICONS, FILE_ICONS, VFS_TOOLBAR_ICONS, fileTypeIcon, getLocale, t, traceBoot, type LocaleKey } from '@nestos/common';
import { createVFSUI, type VFSUIOptions, type VFSPresentationOptions } from '@nestos/vfs-ui';
import type { IFileSystem } from '@nestos/vfs-core';

/** Keep NestOS presentation policies outside the independently usable browser. */
export const nestOSVFSPresentation: VFSPresentationOptions = {
    get locale() { return getLocale(); },
    translate: (key, params) => t(key as LocaleKey, params),
    fileIcon: fileTypeIcon,
    trace: traceBoot,
    icons: { delete: ACTION_ICONS.delete, close: ACTION_ICONS.close, favorite: ACTION_ICONS.favorite, favoriteOutline: PROJECT_ACTION_ICONS.favorite,
        pin: FILE_ICONS.pin, folder: FILE_ICONS.folder, addFile: FILE_BROWSER_ICONS.addFile,
        addFolder: FILE_BROWSER_ICONS.addFolder, refresh: FILE_BROWSER_ICONS.refresh,
        import: VFS_TOOLBAR_ICONS.import, export: VFS_TOOLBAR_ICONS.export, more: FILE_BROWSER_ICONS.more, windows: ACTION_ICONS.opened,
        calendar: ACTION_ICONS.calendarView, clock: ACTION_ICONS.clock },
};

export function createNestOSVFSUI(options: VFSUIOptions, fs: IFileSystem) {
    return createVFSUI({ ...options, presentation: options.presentation ?? nestOSVFSPresentation }, fs);
}
