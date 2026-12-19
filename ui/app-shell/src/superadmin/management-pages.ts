import {ensureLocaleDomain,t} from '@nestos/common';
import {setManagementArchive} from './archive';
import {mountManagementConfirmations, type ManagementPanels} from './workbench-panels';

export async function mountManagementArchive(root: HTMLElement, options: ManagementPanels, open: (id: string) => Promise<void>, report: (error: unknown) => void) {
    await ensureLocaleDomain('superadmin');
    const list = document.createElement('ul');
    list.className = 'superadmin__list';
    const refresh = async () => {
        const rows = (await options.port.listSessions()).filter(session => session.archivedAt !== undefined);
        list.replaceChildren(...rows.map(session => {
            const item = document.createElement('li'), show = document.createElement('button'), restore = document.createElement('button');
            item.className = 'superadmin__row';
            show.type = restore.type = 'button'; show.textContent = session.title;
            show.onclick = () => void open(session.sessionId).catch(report);
            restore.textContent = t('superadmin.session.restore'); restore.hidden = !options.canOperate;
            restore.onclick = () => void setManagementArchive(options.port, session.sessionId, false).then(refresh).catch(report);
            item.append(show, restore);
            return item;
        }));
        if (!rows.length) {const empty = document.createElement('li'); empty.textContent = t('superadmin.session.archiveEmpty'); list.append(empty);}
    };
    await refresh(); root.append(list);
    return () => list.remove();
}

export async function mountManagementPage(root: HTMLElement, id: 'resources' | 'schedules', options: ManagementPanels, report: (error: unknown) => void) {
    await ensureLocaleDomain('superadmin');
    const confirmation = mountManagementConfirmations(root, options, null, report);
    const body = document.createElement('div');
    body.className = 'superadmin__pane';
    root.append(body);
    const settings = {superadmin: options.port, canOperate: () => options.canOperate,
        onProposed: confirmation.upsert, onOpenSession: options.openUrl};
    const create = async () => id === 'resources' ? new (await import('./ResourcesView')).ResourcesView(body, {...settings, onOpenRoute: options.openUrl, onStartDecision: options.startDecision})
        : new (await import('./SchedulesView')).SchedulesView(body, {...settings, isAdmin: () => options.isAdmin});
    try {await (await create()).refresh();}
    catch (error) {confirmation.close(); body.remove(); throw error;}
    return () => {confirmation.close(); body.remove();};
}
