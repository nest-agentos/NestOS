import {ACTION_ICONS, getLocale, t} from '@nestos/common';
import type {MailThread} from '@nestos/mail/contracts';
import {compactMailDate, MAIL_ACTION_ICONS, senderDisplayName, type MailThreadActionKind, type MailThreadList, type MailThreadListActions} from '@nestos/mail/ui';
import {createVFSNavigation, VFS_DOM_EVENTS, type BrowserAction, type BrowserNode} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

export function createMailThreadList(container: HTMLElement, open: (id: string) => void, actions?: MailThreadListActions): MailThreadList {
    const list = document.createElement('div'), empty = document.createElement('p');
    empty.className = 'mail__empty'; empty.hidden = true; empty.textContent = t('mail.noResults');
    container.append(list, empty);
    // Mail signals navigation after the thread has loaded.
    list.addEventListener(VFS_DOM_EVENTS.resourceActivated, event => event.stopPropagation());
    let rows: readonly MailThread[] = [], active = '', selecting = false;
    const byId = () => new Map(rows.map(row => [row.id, row]));
    const navigation = createVFSNavigation({container: list, presentation: nestOSVFSPresentation,
        navigationHeader: {layout: 'inline', search: 'hidden'},
        toolbarOptions: {selectionToggle: false},
        appearance: {showTitle: false, showTimestamp: false}, sort: {by: 'source'}, selection: true,
        actions: actions ? buildMailBrowserActions(actions, byId) : undefined,
        onUserActivate: node => open(node.id)});
    const render = async () => {
        empty.hidden = rows.length > 0;
        await navigation.setItems(rows.map(thread => threadNode(thread, active)));
        await navigation.start();
    };
    return {
        async update(next, id) {rows = next; active = id; await render();},
        async setCurrent(id) {if (active !== id) {active = id; await render();}},
        toggleSelection: () => {selecting = !selecting; navigation.setSelectionMode(selecting); return selecting;},
        clearSelection: () => {selecting = false; navigation.setSelectionMode(false);},
        destroy: () => {navigation.destroy(); list.remove(); empty.remove();},
    };
}

function buildMailBrowserActions(actions: MailThreadListActions, byId: () => Map<string, MailThread>): BrowserAction[] {
    const resolve = (nodes: readonly BrowserNode[]) => {
        const lookup = byId();
        return nodes.map(node => lookup.get(node.id)).filter((item): item is MailThread => !!item);
    };
    const defs: Array<{id: MailThreadActionKind; labelKey: Parameters<typeof t>[0]; icon: string; inline?: boolean; confirmKey?: Parameters<typeof t>[0]; protectedByPin?: boolean}> = [
        {id: 'pin', labelKey: 'mail.pin', icon: MAIL_ACTION_ICONS.pin, inline: true},
        {id: 'unpin', labelKey: 'mail.unpin', icon: MAIL_ACTION_ICONS.unpin, inline: true},
        {id: 'markUnread', labelKey: 'mail.markUnread', icon: MAIL_ACTION_ICONS.markUnread},
        {id: 'archive', labelKey: 'mail.archive', icon: MAIL_ACTION_ICONS.archive, inline: true, confirmKey: 'workbench.tags.confirmArchive', protectedByPin: true},
        {id: 'unarchive', labelKey: 'mail.unarchive', icon: MAIL_ACTION_ICONS.unarchive, inline: true, confirmKey: 'workbench.tags.confirmUnarchive'},
        {id: 'move', labelKey: 'mail.move', icon: MAIL_ACTION_ICONS.move, protectedByPin: true},
        {id: 'delete', labelKey: 'mail.delete', icon: MAIL_ACTION_ICONS.delete, protectedByPin: true},
    ];
    return defs.map(def => ({
        id: 'mail-' + def.id,
        label: t(def.labelKey),
        iconHTML: def.icon,
        placements: def.inline ? ['selection', 'menu', 'inline'] as const : ['selection', 'menu'] as const,
        ...(def.confirmKey ? {inlineConfirm: {iconHTML: ACTION_ICONS.markRead, label: t(def.confirmKey)}} : {}),
        state: ctx => {
            const targets = resolve(ctx.selection.length ? ctx.selection : ctx.target ? [ctx.target] : []);
            const visible = actions.available(def.id) && isActionRelevant(def.id, actions.view(), targets);
            const enabled = targets.length > 0 && (!def.protectedByPin || targets.some(item => !item.pinned));
            return {visible, enabled};
        },
        run: async ctx => {
            const targets = resolve(ctx.selection.length ? ctx.selection : ctx.target ? [ctx.target] : []);
            if (targets.length) await actions.run(def.id, targets);
        },
    }));
}

function isActionRelevant(kind: MailThreadActionKind, view: string, targets: readonly MailThread[]): boolean {
    if (kind === 'pin') return targets.some(item => !item.pinned);
    if (kind === 'unpin') return targets.some(item => item.pinned);
    if (kind === 'archive') return view !== 'archived' && targets.some(item => !item.archived && !item.pinned);
    if (kind === 'unarchive') return view === 'archived' || targets.some(item => item.archived);
    if (kind === 'markRead') return targets.some(item => item.unread);
    if (kind === 'markUnread') return targets.some(item => !item.unread);
    return true;
}

function threadNode(thread: MailThread, active: string): BrowserNode {
    const sender = senderDisplayName(thread.from);
    const time = thread.date ? compactMailDate(thread.date, getLocale()) : '';
    const count = thread.count > 1 ? `${thread.count} ${t('mail.messages')}` : '';
    const pinPrefix = thread.pinned ? `📌 ` : '';
    return {id: thread.id, parentId: null, kind: 'file', label: pinPrefix + thread.subject, fileDetails: false, readOnly: true,
        navigationMenu: false, titleLayout: 'stacked', createdAt: thread.date, modifiedAt: thread.modified,
        display: {current: active === thread.id, unread: thread.unread, subtitle: [sender, time, count].filter(Boolean).join(' · ')}};
}
