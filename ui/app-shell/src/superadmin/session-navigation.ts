import type {SuperadminSessionSummary} from '@nestos/app-contracts/superadmin';
import {ACTION_ICONS, ENTITY_ICONS, getLocale, t} from '@nestos/common';
import {formatDateTime} from '@nestos/ui-common';
import {createVFSNavigation, type BrowserAction, type BrowserNode} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

type Options = {
    open(id: string): Promise<void>;
    rename(id: string): Promise<void>;
    remove(ids: readonly string[], signal: AbortSignal): Promise<void>;
    report(error: unknown): void;
};

export class SuperadminSessionList {
    readonly element = document.createElement('div');
    private readonly empty = document.createElement('p');
    private readonly browser;
    private canOperate = false;

    constructor(private readonly options: Options) {
        const list = document.createElement('div');
        this.element.className = 'superadmin__session-browser';
        this.empty.className = 'superadmin__empty';
        this.element.append(this.empty, list);
        this.browser = createVFSNavigation({container: list, presentation: nestOSVFSPresentation,
            navigationHeader: {layout: 'inline'},
            searchPlaceholder: t('superadmin.session.search'), appearance: {showTitle: false, showTimestamp: false},
            sort: {by: 'lastModified', direction: 'desc'}, selection: () => this.canOperate,
            actions: this.actions(), onActivate: node => {void options.open(node.id).catch(options.report);}, onError: options.report});
    }

    async update(rows: readonly SuperadminSessionSummary[], currentId: string | null, canOperate: boolean): Promise<void> {
        this.canOperate = canOperate;
        if (!canOperate) this.browser.setSelectionMode(false);
        this.empty.hidden = rows.length > 0;
        this.empty.textContent = t('superadmin.session.empty');
        await this.browser.setItems(rows.map(row => sessionNode(row, row.sessionId === currentId, canOperate)));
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
        return [rename, remove, bulk];
    }
}

function sessionNode(row: SuperadminSessionSummary, current: boolean, canOperate: boolean): BrowserNode {
    const response = timeDetail('project.lastResponseAt', row.lastResponseAt);
    const created = timeDetail('workbench.created', row.createdAt);
    return {id: row.sessionId, parentId: null, kind: 'file', label: row.title, icon: ENTITY_ICONS.chat,
        modifiedAt: row.updatedAt, readOnly: !canOperate, fileDetails: false,
        display: {current, subtitle: row.isDraft ? t('superadmin.session.draft') : undefined,
            subtitleDetails: [response ?? {label: t('project.lastResponseUnavailable'), text: '', title: '', icon: ''}, ...(created ? [created] : [])]}};
}

function timeDetail(key: 'project.lastResponseAt' | 'workbench.created', at?: number) {
    const date = new Date(at ?? NaN);
    if (!(date.getTime() > 0)) return undefined;
    const text = formatDateTime(date, getLocale());
    return {label: t(key), text, title: text, icon: '', dateTime: date.toISOString()};
}
