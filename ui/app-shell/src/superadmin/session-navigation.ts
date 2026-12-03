import type {SuperadminSessionSummary} from '@nestos/app-contracts/superadmin';
import {ACTION_ICONS, ENTITY_ICONS, FILE_BROWSER_ICONS, PROJECT_ACTION_ICONS, t} from '@nestos/common';
import {createVFSNavigation, navigationTimeDetails, type BrowserAction, type BrowserNode} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

type Options = {
    open(id: string): Promise<void>;
    rename(id: string): Promise<void>;
    remove(ids: readonly string[], signal: AbortSignal): Promise<void>;
    archive(ids: readonly string[], archived: boolean, signal: AbortSignal): Promise<void>;
    report(error: unknown): void;
};

export class SuperadminSessionList {
    readonly element = document.createElement('div');
    private readonly empty = document.createElement('p');
    private readonly browser;
    private canOperate = false;
    private showArchived = false;
    private rows: readonly SuperadminSessionSummary[] = [];
    private currentId: string | null = null;

    constructor(private readonly options: Options) {
        const list = document.createElement('div');
        this.element.className = 'superadmin__session-browser';
        this.empty.className = 'superadmin__empty';
        this.element.append(this.empty, list);
        this.browser = createVFSNavigation({container: list, presentation: nestOSVFSPresentation,
            navigationHeader: {layout: 'inline', primaryAction: 'select-items'},
            searchPlaceholder: t('superadmin.session.search'), appearance: {showTitle: false, showTimestamp: false},
            sort: {by: 'lastModified', direction: 'desc'}, selection: () => this.canOperate,
            actions: this.actions(), onActivate: node => {void options.open(node.id).catch(options.report);}, onError: options.report});
    }

    async update(rows: readonly SuperadminSessionSummary[], currentId: string | null, canOperate: boolean): Promise<void> {
        this.canOperate = canOperate;
        if (!canOperate) this.browser.setSelectionMode(false);
        if (currentId && currentId !== this.currentId) {
            const current = rows.find(row => row.sessionId === currentId);
            if (current) this.showArchived = current.archivedAt !== undefined;
        }
        this.rows = rows;
        this.currentId = currentId;
        await this.renderRows();
    }

    private async renderRows(): Promise<void> {
        const visible = this.rows.filter(row => (row.archivedAt !== undefined) === this.showArchived);
        this.empty.hidden = visible.length > 0;
        this.empty.textContent = t(this.showArchived ? 'superadmin.session.archiveEmpty' : 'superadmin.session.empty');
        await this.browser.setItems(visible.map(row => sessionNode(row, row.sessionId === this.currentId, this.canOperate)));
        await this.browser.start();
    }

    destroy(): void {this.browser.destroy();}

    private actions(): BrowserAction[] {
        const enabled = (target: BrowserNode | null) => this.canOperate && !!target && !target.readOnly;
        const rename: BrowserAction = {id: 'rename-session', label: t('superadmin.session.rename'), iconHTML: ACTION_ICONS.edit, placements: ['menu'],
            state: ({target}) => ({visible: enabled(target), enabled: enabled(target)}),
            run: async ({target}) => {if (target) await this.options.rename(target.id);}};
        const remove: BrowserAction = {id: 'delete-session', label: t('superadmin.session.delete'), iconHTML: ACTION_ICONS.delete, placements: ['menu'],
            state: ({target}) => ({visible: enabled(target), enabled: enabled(target)}),
            run: async ({target}, signal) => {if (target) await this.options.remove([target.id], signal);}};
        const bulk: BrowserAction = {id: 'bulk-delete', label: t('superadmin.session.delete'), iconHTML: ACTION_ICONS.delete, placements: ['selection'],
            state: ({selection}) => ({visible: this.canOperate, enabled: selection.length > 0 && selection.every(enabled)}),
            run: ({selection}, signal) => this.options.remove(selection.map(node => node.id), signal)};
        return [rename, remove, this.archiveAction(true), this.archiveAction(false), bulk, this.archiveFilter(true), this.archiveFilter(false)];
    }

    private archiveAction(archived: boolean): BrowserAction {
        return {id: archived ? 'bulk-archive' : 'bulk-unarchive', label: t(archived ? 'superadmin.session.archive' : 'superadmin.session.restore'),
            iconHTML: archived ? PROJECT_ACTION_ICONS.archive : FILE_BROWSER_ICONS.restore, placements: ['selection'],
            state: ({selection}) => ({visible: this.canOperate && archived !== this.showArchived,
                enabled: selection.length > 0 && selection.every(node => !node.readOnly)}),
            run: ({selection}, signal) => this.options.archive(selection.map(node => node.id), archived, signal)};
    }

    private archiveFilter(archived: boolean): BrowserAction {
        return {id: archived ? 'show-archived-sessions' : 'show-current-sessions',
            label: t(archived ? 'superadmin.session.showArchived' : 'superadmin.session.showCurrent'), placements: ['toolbar'],
            state: () => ({visible: archived !== this.showArchived, enabled: true}),
            run: async () => {this.showArchived = archived; this.browser.setSelectionMode(false); await this.renderRows();}};
    }
}

function sessionNode(row: SuperadminSessionSummary, current: boolean, canOperate: boolean): BrowserNode {
    return {id: row.sessionId, parentId: null, kind: 'file', label: row.title, icon: ENTITY_ICONS.chat,
        createdAt: row.createdAt, modifiedAt: row.updatedAt, readOnly: !canOperate, fileDetails: false,
        display: {current, subtitle: row.isDraft ? t('superadmin.session.draft') : undefined,
            subtitleDetails: navigationTimeDetails({createdAt: row.createdAt, modifiedAt: row.updatedAt}, nestOSVFSPresentation)}};
}
