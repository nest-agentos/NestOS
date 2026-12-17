import './superadmin.css';
import {confirmationTiming,type ReportDelivery} from './confirmation-timing';
import {confirmationDialog} from './confirmation-dialog';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {PendingConfirmationRecord, SessionBlackboardPort, SuperadminChangeEvent, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {openDecisionProposal, ResourcesView} from './ResourcesView';
import {bindConfirmationCards, confirmationStatus, decisionReviewTarget, renderConfirmationCard} from './ConfirmationCard';
import {SchedulesView} from './SchedulesView';
import {ViewRefresh} from '../lifecycle/view-refresh';
import {analysisProgress} from './analysis-progress';
import {mountManagementBlackboard} from './BlackboardView';

const log = createModuleLogger('superadmin-confirmations');

export interface ManagementPanels {
    port: SuperadminPort;
    reportDelivery?: ReportDelivery;
    mcpGrants?: import('@nestos/app-contracts/user-permissions').McpGrantManagement;
    canOperate: boolean;
    isAdmin: boolean;
    observe?(listener: (event: SuperadminChangeEvent) => void): () => void;
    openUrl?(url: string): void;
    openApprovedDecision?(url: string): Promise<void>;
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

export async function setManagementArchive(port: SuperadminPort, sessionId: string, archived: boolean, operationId = randomUUID()): Promise<void> {
    const outcome = await port.setSessionsArchived({operationId, sessionIds: [sessionId], archived});
    const failed = outcome.items.filter(item => item.status === 'failed');
    if (!outcome.items.length || failed.length) {
        const code = failed[0]?.code ?? 'UNKNOWN';
        throw Object.assign(new Error(t('superadmin.session.archivePartial', {count: outcome.items.length - failed.length, details: code})), {code});
    }
}

export function mountManagementConfirmations(host: HTMLElement, options: ManagementPanels, sessionId: string | null,
    report: (error: unknown) => void, {initial, isActive, branch, sessionPort, onInsertPrompt, onSendPrompt}: {
        initial?: PendingConfirmationRecord[]; isActive?: () => boolean; branch?: string;
        sessionPort?: SessionBlackboardPort;
        onInsertPrompt?: (text: string) => Promise<void> | void; onSendPrompt?: (text: string) => Promise<void> | void;
    } = {}) {
    const canAct = (record: PendingConfirmationRecord) => options.canOperate && (record.sessionId ?? null) === sessionId;
    const {dock, render, dialog} = confirmationDock(canAct, canAct);
    host.prepend(dock);
    let records = initial ?? [], revision = 0, closed = false;
    let pendingTiming: ReturnType<typeof confirmationTiming>;
    let blackboard: ReturnType<typeof mountManagementBlackboard> | undefined;
    const renderAll = (list: readonly PendingConfirmationRecord[]) => {
        render(list);
        blackboard?.syncConfirmations(list);
    };
    const upsert = (record: PendingConfirmationRecord) => {
        if (closed) return;
        if (record.status === 'pending' && records.some(item => item.requestId === record.requestId && item.status !== 'pending')) return;
        if (record.status === 'confirmed' && !record.receipt &&
            records.some(item => item.requestId === record.requestId && item.receipt)) return;
        ++revision;
        records = [record, ...records.filter(item => item.requestId !== record.requestId)].slice(0,30);
        renderAll(records);
    };
    const refresh = new ViewRefresh({visible: () => !closed, report: error => {if (!closed) report(error);}, run: async () => {
        const started = revision, timing = pendingTiming;
        pendingTiming = undefined;
        timing?.reading();
        const next = await readConfirmations(options.port, sessionId).catch(error=>{timing?.failed();throw error;});
        if (closed) return;
        if (started !== revision) {refresh.mark('receipt'); return;}
        timing?.rendering(); records = next; renderAll(records); timing?.rendered(false);
    }});
    const release = bindConfirmationCards(dock, {superadmin: options.port, onOpenSession: options.openUrl,
        getRecord: id => records.find(item => item.requestId === id), onChanged: upsert,
        onOpenApprovedDecision: async url => {
            if (!closed && dock.isConnected && (isActive?.() ?? !dock.closest('[hidden], [inert]'))) await options.openApprovedDecision?.(url);
        },
        onDiscuss: record => discussDecision(options, record, canAct(record), () => !closed, upsert), onReviewDecision: record => requestDecisionReview(options.port, record, records, canAct(record))});
    const progress=sessionId&&branch&&options.port.readAnalysisProgress
        ? analysisProgress(host,sessionId,()=>options.port.readAnalysisProgress!(sessionId,branch),isActive) : undefined;
    const mountBlackboard = () => sessionId && branch && (options.port.readBlackboard || sessionPort)
        ? mountManagementBlackboard(host, {
            port: options.port, sessionPort, sessionId, branch, canOperate: options.canOperate, isActive,
            onProposed: record => {
                if (closed) return;
                upsert(record);
                if (canAct(record) && (isActive?.() ?? true) && !host.closest('[hidden],[inert]')) {
                    dialog.show(record.requestId);
                    render(records);
                }
            }, onOpenUrl: options.openUrl, onInsertPrompt, onSendPrompt, report,
        })
        : undefined;
    const listen = (event: SuperadminChangeEvent) => {
        progress?.invalidate(event);
        blackboard?.invalidate(event);
        if (event.kind === 'confirmation') {
            const timing = confirmationTiming(event,sessionId,options.reportDelivery);
            const proposal=event.proposal;
            if (proposal && proposal.sessionId===sessionId && proposal.requestId===event.resourceId
                && proposal.operationId===event.operationId && proposal.status==='pending') {
                timing?.rendering(); upsert(proposal); timing?.rendered(true); return;
            }
            pendingTiming=timing;
        }
        if (['confirmation', 'permissions', 'refresh'].includes(event.kind)) refresh.mark(event.kind);
    };
    const visibility = new MutationObserver(() => {
        if (host.hidden || host.inert || isActive?.() === false) dialog.dismiss();
    });
    visibility.observe(host, {attributes:true, attributeFilter:['hidden','inert']});
    let stop: (() => void) | undefined;
    const startAuxiliary = () => {
        if (closed) return;
        blackboard = mountBlackboard();
        stop = options.observe?.(listen) ?? options.port.onChange(listen,undefined,sessionId ?? undefined);
        progress?.start();
        blackboard?.start();
        if (!initial) void refresh.flush();
    };
    let deferTimer: ReturnType<typeof setTimeout> | undefined;
    if (initial) {
        renderAll(records);
        startAuxiliary();
    } else {
        // Defer secondary superadmin panels and subscriptions so the primary session editor renders with zero extra API calls.
        deferTimer = setTimeout(startAuxiliary, 350);
    }
    return {upsert, close: () => {closed = true; clearTimeout(deferTimer); visibility.disconnect(); dialog.dismiss(); void refresh.close(); stop?.(); release(); progress?.close(); blackboard?.close(); dock.remove();}};
}

async function requestDecisionReview(port: SuperadminPort, record: PendingConfirmationRecord, records: readonly PendingConfirmationRecord[], allowed: boolean) {
    const target = decisionReviewTarget(record);
    if (!allowed || !target) throw new Error(t('superadmin.confirm.decisionReviewUnavailable'));
    const pending = records.find(candidate => candidate.action === 'kanban.decision.review' && candidate.params.accept === true
        && confirmationStatus(candidate) === 'pending' && candidate.sessionId === record.sessionId && candidate.items.length === 1
        && candidate.items[0].decisionReview && candidate.items[0].target.id === target.id
        && candidate.items[0].target.parentId === target.parentId && candidate.items[0].target.scope === target.scope);
    return pending ?? await port.proposeAction({action: 'kanban.decision.review', target, params: {accept: true}, sessionId: record.sessionId});
}

async function discussDecision(options: ManagementPanels, record: PendingConfirmationRecord, allowed: boolean, active: () => boolean,
    upsert: (record: PendingConfirmationRecord) => void): Promise<PendingConfirmationRecord | undefined> {
    const target = record.items[0]?.target;
    if (!allowed || record.isBatch || !target) throw new Error(t('superadmin.confirm.discussUnavailable'));
    if (target.kind === 'kanban-decision') {
        const {details} = await options.port.inspectResource(target);
        if (typeof details.decisionSessionUrl !== 'string' || !options.openUrl) throw new Error(t('superadmin.confirm.discussUnavailable'));
        if (active()) options.openUrl(details.decisionSessionUrl);
        return;
    }
    if (record.action !== 'kanban.decision.create') return;
    const projects = await options.port.listResources({kind: 'project', limit: 100});
    if (!active()) return;
    const candidates = projects.items.filter(row => row.source === 'cells' && row.projectId);
    if (!candidates.length) throw new Error(t('superadmin.confirm.selectExecutionProject'));
    openDecisionProposal(candidates, record.params, async params => {
        if (!active()) return;
        upsert(await options.port.proposeAction({action: 'kanban.decision.discuss', target: {...target, revision: undefined}, params, sessionId: record.sessionId}));
    });
}

async function readConfirmations(port: SuperadminPort, sessionId: string | null): Promise<PendingConfirmationRecord[]> {
    const started = performance.now(), operationId = randomUUID();
    const fields = {operation: 'superadmin.confirmations.refresh', operationId, stage: 'read', sessionId};
    try {
        const records = await port.listConfirmations({sessionId, limit: 30});
        log.debug('confirmations.read', {...fields, result: 'success', count: records.length, durationMs: Math.round(performance.now() - started)});
        return records;
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        log.warn('confirmations.read', {...fields, result: 'failure', durationMs: Math.round(performance.now() - started),
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'CONFIRMATION_LIST_FAILED'});
        throw error;
    }
}

function confirmationDock(canDiscuss: (record: PendingConfirmationRecord) => boolean, canReview: (record: PendingConfirmationRecord) => boolean) {
    const dock = document.createElement('details'), heading = document.createElement('summary'), body = document.createElement('div');
    dock.className = 'superadmin__confirm-dock'; dock.hidden = true; dock.open = true;
    body.className = 'superadmin__confirm-dock-content'; dock.append(heading, body);
    const history = document.createElement('details'), summary = document.createElement('summary');
    summary.textContent = t('superadmin.confirm.history');
    const cards = new Map<string, {markup: string; element: HTMLElement}>();
    let current: readonly PendingConfirmationRecord[] = [];
    const dialog = confirmationDialog(dock, () => render(current));
    const render = (records: readonly PendingConfirmationRecord[]): void => {
        current = records;
        const remaining = new Set(records.map(record => record.requestId));
        for (const [id, card] of cards) if (!remaining.has(id)) {card.element.remove(); cards.delete(id);}
        const rows = records.map(record => {
            const markup = renderConfirmationCard(record, canDiscuss(record), canReview(record)), prior = cards.get(record.requestId);
            if (prior?.markup === markup) return prior.element;
            const template = document.createElement('template'); template.innerHTML = markup;
            const element = template.content.firstElementChild as HTMLElement;
            prior?.element.remove(); cards.set(record.requestId, {markup, element});
            return element;
        });
        const selected = dialog.current();
        if (selected && !remaining.has(selected)) return dialog.dismiss();
        const active = selected ? cards.get(selected)?.element : undefined;
        placeConfirmationNodes(dialog.slot, active ? [active] : []);
        const [latest, ...older] = rows.filter(row => row !== active);
        placeConfirmationNodes(body, latest ? [latest, ...(older.length ? [history] : [])] : []);
        placeConfirmationNodes(history, [summary, ...older]);
        const pending = records.filter(record => confirmationStatus(record) === 'pending').length;
        const title = pending ? t('workbench.superadmin.confirmationsCount', {count: pending})
            : t('superadmin.confirm.recordsCount', {count: rows.length});
        if (heading.textContent !== title) heading.textContent = title;
        dock.hidden = rows.length === 0;
    };
    return {dock, render, dialog};
}

function placeConfirmationNodes(parent: HTMLElement, children: readonly HTMLElement[]): void {
    let cursor = parent.firstElementChild;
    for (const element of children) {
        if (element !== cursor) parent.insertBefore(element, cursor);
        cursor = element.nextElementSibling;
    }
    while (cursor) {const next = cursor.nextElementSibling; cursor.remove(); cursor = next;}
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
