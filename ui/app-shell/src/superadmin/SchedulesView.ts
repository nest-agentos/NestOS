import { escapeHTML, t } from '@nestos/common';
import type {
    PendingConfirmationRecord,
    SuperadminPort,
    SuperadminRunRecord,
    SuperadminScheduleRecord,
} from '@nestos/app-contracts/superadmin';

export interface SchedulesViewOptions {
    superadmin: SuperadminPort;
    canOperate: () => boolean;
    isAdmin: () => boolean;
    onProposed: (confirmation: PendingConfirmationRecord) => void;
    onOpenSession?: (url: string) => void;
}

/** Renders persisted superadmin schedules and dispatched runs with control & reconciliation actions. */
export class SchedulesView {
    private schedules: SuperadminScheduleRecord[] = [];
    private runs: SuperadminRunRecord[] = [];

    constructor(private readonly root: HTMLElement, private readonly options: SchedulesViewOptions) {}

    seed(schedules: SuperadminScheduleRecord[], runs: SuperadminRunRecord[]): void {
        this.schedules = [...schedules];
        this.runs = [...runs];
    }

    async refresh(): Promise<void> {
        const [schedules, runsPage] = await Promise.all([
            this.options.superadmin.listSchedules({ limit: 50 }),
            this.options.superadmin.listRuns({ limit: 50 }),
        ]);
        this.schedules = schedules;
        this.runs = runsPage.items;
        this.render();
    }

    render(): void {
        const scrollTop = this.root.parentElement?.scrollTop ?? this.root.scrollTop;
        const schedulesHtml = this.schedules.length
            ? this.schedules.map(schedule => this.renderSchedule(schedule)).join('')
            : `<p class="superadmin__empty">${escapeHTML(t('superadmin.schedules.empty'))}</p>`;

        const runsHtml = this.runs.length
            ? this.runs.map(run => this.renderRun(run)).join('')
            : `<p class="superadmin__empty">${escapeHTML(t('superadmin.runs.empty'))}</p>`;

        this.root.innerHTML = `<div class="superadmin__section">
            <h3 class="superadmin__section-title">${escapeHTML(t('superadmin.schedules.title'))}</h3>
            <ul class="superadmin__list">${schedulesHtml}</ul>
            <h3 class="superadmin__section-title">${escapeHTML(t('superadmin.runs.title'))}</h3>
            <ul class="superadmin__list">${runsHtml}</ul>
        </div>`;
        this.bind();
        if (scrollTop > 0) {
            if (this.root.parentElement) this.root.parentElement.scrollTop = scrollTop;
            this.root.scrollTop = scrollTop;
        }
    }

    private renderSchedule(schedule: SuperadminScheduleRecord): string {
        const canOperate = this.options.canOperate();
        const nextText = schedule.nextRunAt ? new Date(schedule.nextRunAt).toLocaleString() : '—';
        const actions = canOperate ? `<div class="superadmin__row-actions">
            ${schedule.status === 'active'
                ? `<button type="button" class="superadmin__btn" data-sched-action="schedule.pause" data-sched-id="${escapeHTML(schedule.scheduleId)}">${escapeHTML(t('superadmin.schedules.pause'))}</button>
                   <button type="button" class="superadmin__btn" data-sched-action="schedule.run_now" data-sched-id="${escapeHTML(schedule.scheduleId)}">${escapeHTML(t('superadmin.schedules.runNow'))}</button>`
                : schedule.status === 'paused' || schedule.status === 'needs_reconfirmation'
                    ? `<button type="button" class="superadmin__btn" data-sched-action="schedule.resume" data-sched-id="${escapeHTML(schedule.scheduleId)}">${escapeHTML(t('superadmin.schedules.resume'))}</button>`
                    : ''}
            ${schedule.status !== 'cancelled' && schedule.status !== 'completed'
                ? `<button type="button" class="superadmin__btn" data-sched-action="schedule.cancel" data-sched-id="${escapeHTML(schedule.scheduleId)}">${escapeHTML(t('superadmin.schedules.cancel'))}</button>`
                : ''}
        </div>` : '';

        return `<li class="superadmin__row" data-schedule-id="${escapeHTML(schedule.scheduleId)}">
            <div class="superadmin__row-main">
                <div class="superadmin__row-title">
                    <span>${escapeHTML(schedule.title)}</span>
                    <span class="superadmin__badge">${escapeHTML(schedule.status)}</span>
                </div>
                <div class="superadmin__row-sub">${escapeHTML(schedule.target.id)} · next=${escapeHTML(nextText)}${schedule.lastErrorCode ? ` · ${escapeHTML(schedule.lastErrorCode)}` : ''}</div>
            </div>
            ${actions}
        </li>`;
    }

    private renderRun(run: SuperadminRunRecord): string {
        const canOperate = this.options.canOperate();
        const active = run.slotHeld || ['reserved', 'submitting', 'accepted', 'running', 'waiting_approval', 'unknown'].includes(run.stage);
        const sessionLink = run.targetSessionUrl
            ? `<a class="superadmin__link" href="${escapeHTML(run.targetSessionUrl)}" data-open-run-session="${escapeHTML(run.targetSessionUrl)}">${escapeHTML(t('superadmin.runs.openSession'))}</a>`
            : '';
        const actions = `<div class="superadmin__row-actions">
            ${sessionLink}
            ${canOperate && active ? `<button type="button" class="superadmin__btn" data-run-action="run.reconcile" data-run-id="${escapeHTML(run.runId)}">${escapeHTML(t('superadmin.runs.reconcile'))}</button>` : ''}
            ${canOperate && active ? `<button type="button" class="superadmin__btn" data-run-action="run.cancel" data-run-id="${escapeHTML(run.runId)}">${escapeHTML(t('superadmin.runs.cancel'))}</button>` : ''}
            ${canOperate && this.options.isAdmin() && run.stage === 'unknown'
                ? `<button type="button" class="superadmin__btn" data-run-action="run.abandon" data-run-id="${escapeHTML(run.runId)}">${escapeHTML(t('superadmin.runs.abandon'))}</button>`
                : ''}
        </div>`;

        return `<li class="superadmin__row" data-run-id="${escapeHTML(run.runId)}">
            <div class="superadmin__row-main">
                <div class="superadmin__row-title">
                    <span>${escapeHTML(run.target.id)} (${escapeHTML(run.operationId.slice(0, 8))})</span>
                    <span class="superadmin__badge">${escapeHTML(run.stage)}</span>
                </div>
                <div class="superadmin__row-sub">${escapeHTML(new Date(run.scheduledAt).toLocaleString())}${run.errorCode ? ` · ${escapeHTML(run.errorCode)}` : ''}${run.errorMessage ? ` (${escapeHTML(run.errorMessage)})` : ''}</div>
            </div>
            ${actions}
        </li>`;
    }

    private bind(): void {
        this.root.querySelectorAll<HTMLButtonElement>('[data-sched-action]').forEach(btn => {
            btn.addEventListener('click', () => {
                const schedule = this.schedules.find(row => row.scheduleId === btn.dataset.schedId);
                const action = btn.dataset.schedAction as 'schedule.pause' | 'schedule.resume' | 'schedule.cancel' | 'schedule.run_now' | undefined;
                if (!schedule || !action) return;
                void this.options.superadmin.proposeAction({
                    action,
                    target: { kind: 'schedule', scope: `user:${schedule.ownerId}`, id: schedule.scheduleId, revision: String(schedule.controlRevision) },
                }).then(confirm => this.options.onProposed(confirm));
            });
        });

        this.root.querySelectorAll<HTMLButtonElement>('[data-run-action]').forEach(btn => {
            btn.addEventListener('click', () => {
                const run = this.runs.find(row => row.runId === btn.dataset.runId);
                const action = btn.dataset.runAction as 'run.reconcile' | 'run.cancel' | 'run.abandon' | undefined;
                if (!run || !action) return;
                void this.options.superadmin.proposeAction({
                    action,
                    target: { kind: 'run', scope: `user:${run.ownerId}`, id: run.runId },
                    ...(action === 'run.abandon' ? { params: { reason: 'Node unreachable; abandoned via superadmin UI' } } : {}),
                }).then(confirm => this.options.onProposed(confirm));
            });
        });

        this.root.querySelectorAll<HTMLAnchorElement>('[data-open-run-session]').forEach(link => {
            link.addEventListener('click', event => {
                if (!this.options.onOpenSession) return;
                event.preventDefault();
                const url = link.dataset.openRunSession;
                if (url) this.options.onOpenSession(url);
            });
        });
    }
}
