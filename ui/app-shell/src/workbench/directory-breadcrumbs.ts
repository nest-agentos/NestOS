import { createDirectoryBreadcrumbs as createBreadcrumbs, type DirectoryBreadcrumb } from '@nestos/vfs-ui';
import { directoryPresentation } from './directory-presentation';

export function createDirectoryBreadcrumbs(items: DirectoryBreadcrumb[], open: (id: string) => void): HTMLElement {
    return createBreadcrumbs(items, open, directoryPresentation());
}
