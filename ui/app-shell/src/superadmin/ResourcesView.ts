import { ACTION_ICONS, escapeHTML, t } from '@nestos/common';
import type {
    PendingConfirmationRecord,
    SuperadminPort,
    SuperadminResourceKind,
    SuperadminResourcePage,
    SuperadminResourceSummary,
} from '@nestos/app-contracts/superadmin';

const FILTER_KINDS: ReadonlyArray<SuperadminResourceKind | ''> = [
    '',
    'project',
    'cells-node',
    'schedule',
    'run',
    'session',
    'host',
    'account',
    'model-connection',
    'model-budget',
    'agent',
    'flow',
    'kanban-board',
    'audit',
];

export interface ResourcesViewOptions {
    superadmin: SuperadminPort;
    canOperate: () => boolean;
    onProposed: (confirmation: PendingConfirmationRecord) => void;
    onOpenRoute?: (url: string) => void;
}

/** Renders the filterable, paginated superadmin resource catalog with degraded-source warnings. */
export class ResourcesView {
    private kind: SuperadminResourceKind | '' = '';
    private query = '';
    private page: SuperadminResourcePage | undefined;
    private items: SuperadminResourceSummary[] = [];
    private error?: string;

    constructor(private readonly root: HTMLElement, private readonly options: ResourcesViewOptions) {}

    seed(initialPage: SuperadminResourcePage): void {
        this.page = initialPage;
        this.items = [...initialPage.items];
    }

    async refresh(append = false): Promise<void> {
        const cursor = append ? this.page?.nextCursor : undefined;
        const page = await this.options.superadmin.listResources({
            ...(this.kind ? { kind: this.kind } : {}),
            ...(this.query.trim() ? { query: this.query.trim() } : {}),
            ...(cursor ? { cursor } : {}),
            limit: 40,
        });
        this.page = page;
        this.items = append ? [...this.items, ...page.items] : [...page.items];
        this.render();
    }

    render(): void {
        const kindsHtml = FILTER_KINDS.map(kind => {
            const label = kind === '' ? t('superadmin.resources.filterAll') : kind;
            return `<option value="${escapeHTML(kind)}"${this.kind === kind ? ' selected' : ''}>${escapeHTML(label)}</option>`;
        }).join('');

        const degradedHtml = this.page?.degradedSources?.length
            ? `<div class="superadmin__warning">${escapeHTML(t('superadmin.resources.degraded', {
                sources: this.page.degradedSources.map(s => `${s.source} (${s.code})`).join(', '),
            }))}</div>`
            : '';

        const incompleteHtml = this.page && !this.page.complete && this.page.incompleteReason
            ? `<div class="superadmin__warning">${escapeHTML(t('superadmin.resources.incomplete', { reason: this.page.incompleteReason }))}</div>`
            : '';

        const rowsHtml = this.items.length
            ? this.items.map(item => this.renderRow(item)).join('')
            : `<p class="superadmin__empty">${escapeHTML(t('superadmin.resources.empty'))}</p>`;

        const loadMoreHtml = this.page?.nextCursor
            ? `<div class="superadmin__footer-actions"><button type="button" class="superadmin__btn" data-res-more>${escapeHTML(t('superadmin.resources.loadMore'))}</button></div>`
            : '';

        this.root.innerHTML = `<div class="superadmin__section">
            <div class="superadmin__toolbar">
                <select class="superadmin__select" data-res-kind aria-label="${escapeHTML(t('superadmin.resources.filterKind'))}">${kindsHtml}</select>
                <input type="search" class="superadmin__input" data-res-search value="${escapeHTML(this.query)}" placeholder="${escapeHTML(t('superadmin.resources.searchPlaceholder'))}">
                <button type="button" class="superadmin__btn" data-res-refresh>${ACTION_ICONS.refreshView}<span>${escapeHTML(t('superadmin.resources.refresh'))}</span></button>
            </div>
            ${degradedHtml}
            ${incompleteHtml}
            ${this.error ? `<p class="superadmin__error" role="alert">${escapeHTML(this.error)}</p>` : ''}
            <ul class="superadmin__list">${rowsHtml}</ul>
            ${loadMoreHtml}
        </div>`;
        this.bind();
    }

    private renderRow(item: SuperadminResourceSummary): string {
        const canOperate = this.options.canOperate();
        const actionsHtml = item.ref.kind === 'project' && canOperate && item.availableActions.length > 0
            ? `<div class="superadmin__row-actions">
                ${item.availableActions.includes('session.create') ? `<button type="button" class="superadmin__btn" data-propose-session="${escapeHTML(item.ref.id)}">${escapeHTML(t('superadmin.resources.proposeSession'))}</button>` : ''}
                ${item.availableActions.includes('schedule.create') ? `<button type="button" class="superadmin__btn" data-propose-schedule="${escapeHTML(item.ref.id)}">${escapeHTML(t('superadmin.resources.proposeSchedule'))}</button>` : ''}
            </div>`
            : '';
        return `<li class="superadmin__row" data-resource-id="${escapeHTML(item.ref.id)}">
            <div class="superadmin__row-main">
                <div class="superadmin__row-title">
                    <span>${escapeHTML(item.title)}</span>
                    <span class="superadmin__badge">${escapeHTML(item.ref.kind)}</span>
                    ${item.source ? `<span class="superadmin__badge">${escapeHTML(item.source)}</span>` : ''}
                    ${item.status ? `<span class="superadmin__badge">${escapeHTML(item.status)}</span>` : ''}
                </div>
                ${item.subtitle ? `<div class="superadmin__row-sub">${escapeHTML(item.subtitle)}</div>` : ''}
            </div>
            ${actionsHtml}
        </li>`;
    }

    private bind(): void {
        this.root.querySelector<HTMLSelectElement>('[data-res-kind]')?.addEventListener('change', e => {
            this.kind = (e.currentTarget as HTMLSelectElement).value as SuperadminResourceKind | '';
            void this.refresh();
        });
        this.root.querySelector<HTMLInputElement>('[data-res-search]')?.addEventListener('input', e => {
            this.query = (e.currentTarget as HTMLInputElement).value;
            void this.refresh();
        });
        this.root.querySelector('[data-res-refresh]')?.addEventListener('click', () => {
            void this.refresh();
        });
        this.root.querySelector('[data-res-more]')?.addEventListener('click', () => {
            void this.refresh(true);
        });
        this.root.querySelectorAll<HTMLButtonElement>('[data-propose-session]').forEach(btn => {
            btn.addEventListener('click', () => {
                const item = this.items.find(row => row.ref.id === btn.dataset.proposeSession);
                if (!item) return;
                void this.options.superadmin.proposeAction({
                    action: 'session.create',
                    target: item.ref,
                    params: { prompt: `Inspect ${item.title}`, ...(item.profileId ? {profileId: item.profileId} : {}) },
                }).then(confirm => this.options.onProposed(confirm)).catch(error => this.showError(error));
            });
        });
        this.root.querySelectorAll<HTMLButtonElement>('[data-propose-schedule]').forEach(btn => {
            btn.addEventListener('click', () => {
                const item = this.items.find(row => row.ref.id === btn.dataset.proposeSchedule);
                if (!item) return;
                const runAtUtc = new Date(Date.now() + 3600_000).toISOString();
                void this.options.superadmin.proposeAction({
                    action: 'schedule.create',
                    target: item.ref,
                    params: {
                        title: `Scheduled ${item.title}`,
                        trigger: { kind: 'once', runAtUtc },
                        prompt: `Analyze ${item.title}`,
                        unattended: true,
                    },
                }).then(confirm => this.options.onProposed(confirm)).catch(error => this.showError(error));
            });
        });
    }

    private showError(error: unknown): void {
        this.error = error instanceof Error ? error.message : String(error);
        this.render();
    }
}
