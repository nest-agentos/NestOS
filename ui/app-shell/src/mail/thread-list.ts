import {t} from '@nestos/common';
import {formatDateTime} from '@nestos/ui-common-adapter';
import type {MailThread} from '@nestos/mail/contracts';
import type {MailThreadList} from '@nestos/mail/ui';
import {createVFSNavigation, VFS_DOM_EVENTS, type BrowserNode} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';

export function createMailThreadList(container: HTMLElement, open: (id: string) => void): MailThreadList {
    const list = document.createElement('div'), empty = document.createElement('p');
    empty.className = 'mail__empty'; empty.hidden = true; empty.textContent = t('mail.noResults');
    container.append(list, empty);
    // Mail signals navigation after the thread has loaded.
    list.addEventListener(VFS_DOM_EVENTS.resourceActivated, event => event.stopPropagation());
    const navigation = createVFSNavigation({container: list, presentation: nestOSVFSPresentation,
        navigationHeader: {layout: 'inline', search: 'hidden', primaryAction: 'select-items'},
        appearance: {showTitle: false, showTimestamp: false}, sort: {by: 'source'}, selection: true,
        onUserActivate: node => open(node.id)});
    let rows: readonly MailThread[] = [], active = '';
    const render = async () => {
        empty.hidden = rows.length > 0;
        await navigation.setItems(rows.map(thread => threadNode(thread, active)));
        await navigation.start();
    };
    return {
        async update(next, id) {rows = next; active = id; await render();},
        async setCurrent(id) {if (active !== id) {active = id; await render();}},
        clearSelection: () => navigation.setSelectionMode(false),
        destroy: () => {navigation.destroy(); list.remove(); empty.remove();},
    };
}

function threadNode(thread: MailThread, active: string): BrowserNode {
    return {id: thread.id, parentId: null, kind: 'file', label: thread.subject, fileDetails: false, readOnly: true,
        titleLayout: 'stacked', createdAt: thread.date, modifiedAt: thread.modified,
        display: {current: active === thread.id, unread: thread.unread, subtitle: [
            thread.from, thread.date ? formatDateTime(new Date(thread.date)) : undefined,
            `${thread.count} ${t('mail.messages')}`, t(thread.unread ? 'mail.unread' : 'mail.read'),
        ].filter(Boolean).join(' · ')}};
}
