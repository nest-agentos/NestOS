import {ACTION_ICONS, t} from '@nestos/common';
import {FilterPanel} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

/** Only NestOS wording and business content styling remain in the host. */
export class NavigationFilters extends FilterPanel {
    constructor(label = t('workbench.filters'), options: {iconOnly?: boolean} = {}) {
        super({label, ...options, iconHTML: ACTION_ICONS.filter}, nestOSVFSPresentation);
        this.content.classList.add('workbench-filters-content');
    }
}
