import {getLocale, t} from '@nestos/common';
import type {MailThread} from '@nestos/mail/contracts';
import {compactMailDate, MAIL_ACTION_ICONS, senderDisplayName, type MailThreadActionKind, type MailThreadList, type MailThreadListActions} from '@nestos/mail/ui';
import {createVFSNavigation, VFS_DOM_EVENTS, type ActionContext, type BrowserAction, type BrowserNode} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

function mailNavigation(container: HTMLElement, open: (id: string) => void, actions?: BrowserAction[]) {
    return createVFSNavigation({container, presentation: nestOSVFSPresentation, actions,
        navigationHeader: {layout: 'inline', search: 'hidden'}, toolbarOptions: {selectionToggle: false},
        appearance: {showTitle: false, showTimestamp: false}, sort: {by: 'source'}, selection: true,
        onUserActivate: node => open(node.id)});
}

export function createMailThreadList(container: HTMLElement, open: (id: string) => void, actions?: MailThreadListActions): MailThreadList {
    const list = document.createElement('div'), empty = document.createElement('p');
    empty.className = 'mail__empty'; empty.hidden = true; empty.textContent = t('mail.noResults');
    container.append(list, empty);
    // Mail signals navigation after the thread has loaded.
    const deferActivation = (event: Event) => event.stopPropagation();
    list.addEventListener(VFS_DOM_EVENTS.resourceActivated, deferActivation);
    const threads = new Map<string, MailThread>();
    const navigation = mailNavigation(list, open, actions && buildMailBrowserActions(actions, threads));
    let rows: BrowserNode[] = [], active = '';
    return {
        async update(next, id) {
            threads.clear();
            rows = next.map(thread => {threads.set(thread.id, thread); return threadNode(thread, id);});
            active = id; empty.hidden = rows.length > 0;
            await navigation.setItems(rows);
            await navigation.start();
        },
        async setCurrent(id) {
            if (active === id) return;
            rows = rows.map(row => row.id === active || row.id === id ? {...row, display: {...row.display, current: row.id === id}} : row);
            active = id; await navigation.setItems(rows);
        },
        scrollToTop() {const body = list.querySelector('.vfs-node-list__body'); if (body) body.scrollTop = 0;},
        toggleSelection: () => {navigation.setSelectionMode(!navigation.getSelectionMode()); return navigation.getSelectionMode();},
        clearSelection: () => navigation.setSelectionMode(false),
        destroy() {list.removeEventListener(VFS_DOM_EVENTS.resourceActivated, deferActivation); navigation.destroy(); list.remove(); empty.remove();},
    };
}

const menuActions = ['pin', 'unpin', 'markUnread', 'archive', 'unarchive', 'move', 'delete'] as const;
const inline = new Set<MailThreadActionKind>(['pin', 'unpin', 'archive', 'unarchive']);
const protectedByPin = new Set<MailThreadActionKind>(['archive', 'move', 'delete']);

function buildMailBrowserActions(actions: MailThreadListActions, threads: ReadonlyMap<string, MailThread>): BrowserAction[] {
    const resolve = ({selection, target}: ActionContext) => {
        const nodes = selection.length ? selection : target ? [target] : [];
        return nodes.map(node => threads.get(node.id)).filter((item): item is MailThread => !!item);
    };
    return menuActions.map(id => ({
        id: 'mail-' + id, label: t(`mail.${id}`), iconHTML: MAIL_ACTION_ICONS[id],
        placements: inline.has(id) ? ['selection', 'menu', 'inline'] : ['selection', 'menu'],
        state: context => {
            const targets = resolve(context);
            const visible = actions.available(id) && isActionRelevant(id, actions.view(), targets);
            const enabled = targets.length > 0 && (!protectedByPin.has(id) || targets.some(item => !item.pinned));
            return {visible, enabled};
        },
        run: async context => {
            const targets = resolve(context);
            if (targets.length) await actions.run(id, targets);
        },
    }));
}

function isActionRelevant(kind: MailThreadActionKind, view: string, targets: readonly MailThread[]): boolean {
    if (kind === 'pin') return targets.some(item => !item.pinned);
    if (kind === 'unpin') return targets.some(item => item.pinned);
    if (kind === 'archive') return view !== 'archived' && targets.some(item => !item.archived && !item.pinned);
    if (kind === 'unarchive') return view === 'archived' || targets.some(item => item.archived);
    if (kind === 'markUnread') return targets.some(item => !item.unread);
    return true;
}

function threadNode(thread: MailThread, active: string): BrowserNode {
    const sender = senderDisplayName(thread.from);
    const time = thread.date ? compactMailDate(thread.date, getLocale()) : '';
    const count = thread.count > 1 ? `${thread.count} ${t('mail.messages')}` : '';
    return {id: thread.id, parentId: null, kind: 'file', label: thread.subject, fileDetails: false, readOnly: true,
        icon: thread.pinned ? MAIL_ACTION_ICONS.pin : undefined, navigationMenu: false, titleLayout: 'stacked', createdAt: thread.date, modifiedAt: thread.modified,
        display: {current: active === thread.id, unread: thread.unread, subtitle: [sender, time, count].filter(Boolean).join(' · ')}};
}
