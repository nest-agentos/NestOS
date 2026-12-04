import {randomUUID, t} from '@nestos/common';
import type {PendingConfirmationRecord, SuperadminChangeEvent, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {bindConfirmationCards, renderConfirmationCard} from './ConfirmationCard';
import {ResourcesView} from './ResourcesView';
import {SchedulesView} from './SchedulesView';

export interface ManagementPanels {
    port: SuperadminPort;
    canOperate: boolean;
    isAdmin: boolean;
    observe?(listener: (event: SuperadminChangeEvent) => void): () => void;
    openUrl?(url: string): void;
    startDecision?(id: string): Promise<void>;
}

export async function mountManagementArchive(root: HTMLElement, options: ManagementPanels, open: (id: string) => Promise<void>, report: (error: unknown) => void) {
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

export async function setManagementArchive(port: SuperadminPort, sessionId: string, archived: boolean): Promise<void> {
    const outcome = await port.setSessionsArchived({operationId: randomUUID(), sessionIds: [sessionId], archived});
    const item = outcome.items.find(row => row.sessionId === sessionId);
    if (item?.status !== 'succeeded') throw Object.assign(new Error(t('superadmin.session.archivePartial', {count: 0, details: item?.code ?? 'UNKNOWN'})), {code: item?.code});
}

export function mountManagementConfirmations(host: HTMLElement, options: ManagementPanels, sessionId: string | null,
    report: (error: unknown) => void, initial?: PendingConfirmationRecord[]) {
    const dock = document.createElement('section');
    dock.className = 'superadmin__confirm-dock';
    dock.hidden = true;
    host.prepend(dock);
    let records = initial ?? [], current = 0, closed = false;
    const render = () => {
        const expanded = dock.querySelector('details')?.open ?? false;
        dock.hidden = records.length === 0;
        dock.innerHTML = records.slice(0, 1).map(renderConfirmationCard).join('');
        if (records.length > 1) {
            const history = document.createElement('details'), summary = document.createElement('summary');
            history.open = expanded;
            summary.textContent = t('superadmin.confirm.history');
            history.append(summary);
            history.insertAdjacentHTML('beforeend', records.slice(1).map(renderConfirmationCard).join(''));
            dock.append(history);
        }
    };
    const upsert = (record: PendingConfirmationRecord) => {
        ++current;
        records = [record, ...records.filter(item => item.requestId !== record.requestId)];
        render();
    };
    const refresh = async () => {
        const id = ++current;
        const next = await options.port.listConfirmations({sessionId, limit: 30});
        if (!closed && id === current) {records = next; render();}
    };
    const read = () => void refresh().catch(error => {if (!closed) report(error);});
    const release = bindConfirmationCards(dock, {superadmin: options.port, onOpenSession: options.openUrl,
        getRecord: id => records.find(item => item.requestId === id), onChanged: upsert});
    const listen = (event: SuperadminChangeEvent) => {if (event.kind === 'confirmation' || event.kind === 'permissions') read();};
    const stop = options.observe?.(listen) ?? options.port.onChange(listen);
    if (initial) render();
    else read();
    return {upsert, close: () => {closed = true; stop(); release(); dock.remove();}};
}

export async function mountManagementPage(root: HTMLElement, id: 'resources' | 'schedules', options: ManagementPanels, report: (error: unknown) => void) {
    const confirmation = mountManagementConfirmations(root, options, null, report);
    const body = document.createElement('div');
    body.className = 'superadmin__pane';
    root.append(body);
    const settings = {superadmin: options.port, canOperate: () => options.canOperate,
        onProposed: confirmation.upsert, onOpenSession: options.openUrl};
    const view = id === 'resources' ? new ResourcesView(body, {...settings, onOpenRoute: options.openUrl, onStartDecision: options.startDecision})
        : new SchedulesView(body, {...settings, isAdmin: () => options.isAdmin});
    try {await view.refresh();}
    catch (error) {confirmation.close(); body.remove(); throw error;}
    return () => {confirmation.close(); body.remove();};
}
