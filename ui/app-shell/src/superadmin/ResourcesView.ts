import { ACTION_ICONS, escapeHTML, t } from '@nestos/common';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {renderDetailList} from '@nestos/workbench-ui';
import {Modal} from '@nestos/ui-common';
import type {
    PendingConfirmationRecord,
    SuperadminPort,
    SuperadminResourceKind,
    SuperadminResourcePage,
    SuperadminResourceSummary,
    SuperadminActionName,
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
    'notification',
    'agent',
    'flow',
    'kanban-board',
    'audit',
];

const QUICK_KINDS: ReadonlyArray<SuperadminResourceKind | ''> = [
    '',
    'project',
    'session',
    'schedule',
    'run',
    'cells-node',
    'notification',
];

function badgeTone(status?: string): string {
    if (!status) return '';
    const value = status.toLowerCase();
    if (['ready', 'active', 'online', 'succeeded', 'completed', 'ok'].includes(value)) return ' data-tone="ok"';
    if (['running', 'pending', 'waiting_approval', 'submitting', 'accepted', 'reserved'].includes(value)) return ' data-tone="info"';
    if (['degraded', 'paused', 'needs_reconfirmation', 'unknown', 'expired', 'conflicted'].includes(value)) return ' data-tone="warn"';
    if (['failed', 'error', 'offline', 'cancelled', 'rejected'].includes(value)) return ' data-tone="danger"';
    return '';
}

export interface ResourcesViewOptions {
    superadmin: SuperadminPort;
    canOperate: () => boolean;
    onProposed: (confirmation: PendingConfirmationRecord) => void;
    onOpenRoute?: (url: string) => void;
    onStartDecision?: (boardId: string) => Promise<void>;
}

/** Renders the filterable, paginated superadmin resource catalog with degraded-source warnings. */
export class ResourcesView {
    private kind: SuperadminResourceKind | '' = 'project';
    private parent?: SuperadminResourceSummary;
    private generation = 0;
    private query = '';
    private page: SuperadminResourcePage | undefined;
    private items: SuperadminResourceSummary[] = [];
    private error?: string;
    private searchTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly root: HTMLElement, private readonly options: ResourcesViewOptions) {}

    seed(initialPage: SuperadminResourcePage): void {
        this.page = initialPage;
        this.items = [...initialPage.items];
    }

    updateInitialPage(page: SuperadminResourcePage): void {
        if (this.generation !== 0) return;
        this.seed(page);
        this.render();
    }

    async refresh(append = false): Promise<void> {
        const cursor = append ? this.page?.nextCursor : undefined;
        const generation = ++this.generation;
        try {
            const page = await this.options.superadmin.listResources({
                ...(this.kind ? {kind: this.kind} : {}),
                ...(this.parent?.ref.kind === 'project' ? {projectId: this.parent.ref.id} : {}),
                ...(this.parent?.ref.kind === 'kanban-board' ? {boardId: this.parent.ref.id} : {}),
                ...(this.query.trim() ? {query: this.query.trim()} : {}),
                ...(cursor ? {cursor} : {}),
                limit: 40,
            });
            if (generation !== this.generation) return;
            this.error = undefined;
            this.page = page;
            this.items = append ? [...this.items, ...page.items] : [...page.items];
            this.render();
        } catch (error) {
            if (generation === this.generation) this.showError(error);
        }
    }

    render(): void {
        const scrollTop = this.root.parentElement?.scrollTop ?? this.root.scrollTop;
        const activeSearch = document.activeElement instanceof HTMLInputElement && document.activeElement.matches('[data-res-search]')
            ? {start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd} : undefined;
        const kinds = this.parent?.ref.kind === 'kanban-board'
            ? [...FILTER_KINDS, 'kanban-decision', 'kanban-task'] : FILTER_KINDS;
        const kindsHtml = kinds.map(kind => {
            const label = kind === '' ? t('superadmin.resources.filterAll') : kind;
            return `<option value="${escapeHTML(kind)}"${this.kind === kind ? ' selected' : ''}>${escapeHTML(label)}</option>`;
        }).join('');
        const chipsHtml = QUICK_KINDS.map(kind => {
            const label = kind === '' ? t('superadmin.resources.filterAll') : kind;
            return `<button type="button" class="superadmin__chip${this.kind === kind ? ' is-active' : ''}" data-res-chip="${escapeHTML(kind)}" aria-pressed="${this.kind === kind}">${escapeHTML(label)}</button>`;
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
                ${this.query ? `<button type="button" class="superadmin__btn" data-res-clear>${escapeHTML(t('workbench.superadmin.clearSearch'))}</button>` : ''}
                <button type="button" class="superadmin__btn" data-res-refresh>${ACTION_ICONS.refreshView}<span>${escapeHTML(t('superadmin.resources.refresh'))}</span></button>
            </div>
            <div class="superadmin__chips" role="group" aria-label="${escapeHTML(t('superadmin.resources.filterKind'))}">${chipsHtml}</div>
            ${this.parent ? `<button type="button" class="superadmin__btn" data-res-parent>${escapeHTML(this.parent.title)} · ${escapeHTML(t('superadmin.resources.back'))}</button>` : ''}
            ${degradedHtml}
            ${incompleteHtml}
            ${this.error ? `<p class="superadmin__error" role="alert">${escapeHTML(this.error)}</p>` : ''}
            <ul class="superadmin__list">${rowsHtml}</ul>
            ${loadMoreHtml}
        </div>`;
        this.bind();
        if (scrollTop > 0) {
            if (this.root.parentElement) this.root.parentElement.scrollTop = scrollTop;
            this.root.scrollTop = scrollTop;
        }
        if (activeSearch) {
            const input = this.root.querySelector<HTMLInputElement>('[data-res-search]');
            if (input) {
                input.focus({preventScroll: true});
                if (activeSearch.start !== null && activeSearch.end !== null) input.setSelectionRange(activeSearch.start, activeSearch.end);
            }
        }
    }

    private renderRow(item: SuperadminResourceSummary): string {
        const index = this.items.indexOf(item);
        const actionsHtml = this.rowActions(item, index);
        const discussion = item.metadata?.discussionSessionId;
        const sessionUrl = item.ref.kind === 'kanban-decision' && typeof discussion === 'string' && discussion
            ? workbenchHash(discussion) : undefined;
        return `<li class="superadmin__row" data-resource-id="${escapeHTML(item.ref.id)}">
            <div class="superadmin__row-main">
                <div class="superadmin__row-title">
                    ${item.url ? `<a class="superadmin__link" href="${escapeHTML(item.url)}">${escapeHTML(item.title)}</a>` : `<span>${escapeHTML(item.title)}</span>`}
                    <span class="superadmin__badge">${escapeHTML(item.ref.kind)}</span>
                    ${item.source ? `<span class="superadmin__badge">${escapeHTML(item.source)}</span>` : ''}
                    ${item.status ? `<span class="superadmin__badge"${badgeTone(item.status)}>${escapeHTML(item.status)}</span>` : ''}
                </div>
                ${sessionUrl ? `<a class="superadmin__link" href="${escapeHTML(sessionUrl)}" data-res-session>${escapeHTML(t('kanban.enterDecisionSession'))}</a>` : ''}
                ${item.subtitle ? `<div class="superadmin__row-sub">${escapeHTML(item.subtitle)}</div>` : ''}
                ${item.ref.kind === 'audit' ? renderAuditDetails(item) : ''}
            </div>
            ${actionsHtml}
        </li>`;
    }

    private rowActions(item: SuperadminResourceSummary, index: number): string {
        const children = item.ref.kind === 'project' ? ['session'] as const
            : item.ref.kind === 'kanban-board' ? ['kanban-decision', 'kanban-task'] as const : [];
        const browse = children.map(kind => `<button type="button" class="superadmin__btn" data-res-child="${kind}" data-res-index="${index}">${escapeHTML(t(`superadmin.resources.browse.${kind}`))}</button>`);
        const actions = this.options.canOperate() ? item.availableActions.filter(hasManualAction)
            .map(action => `<button type="button" class="superadmin__btn" data-res-action="${action}" data-res-index="${index}">${escapeHTML(t(`superadmin.action.${action}`))}</button>`) : [];
        if (this.options.canOperate() && this.options.onStartDecision && item.ref.kind === 'kanban-board' && item.availableActions.includes('kanban.decision.create')) {
            actions.push(`<button type="button" class="superadmin__btn" data-res-start-decision data-res-index="${index}">${escapeHTML(t('conversationNavigation.startDecision'))}</button>`);
        }
        if (this.options.canOperate() && item.availableActions.includes('kanban.decision.review')) {
            actions.push(...[true, false].map(accept => `<button type="button" class="superadmin__btn" data-res-action="kanban.decision.review" data-res-accept="${accept}" data-res-index="${index}">${escapeHTML(t(accept ? 'superadmin.action.decision.accept' : 'superadmin.action.decision.reject'))}</button>`));
        }
        return browse.length || actions.length ? `<div class="superadmin__row-actions">${[...browse, ...actions].join('')}</div>` : '';
    }

    private bind(): void {
        this.root.querySelector<HTMLSelectElement>('[data-res-kind]')?.addEventListener('change', e => {
            this.selectKind((e.currentTarget as HTMLSelectElement).value as SuperadminResourceKind | '');
        });
        this.root.querySelectorAll<HTMLButtonElement>('[data-res-chip]').forEach(chip => {
            chip.addEventListener('click', () => this.selectKind((chip.dataset.resChip ?? '') as SuperadminResourceKind | ''));
        });
        const search = this.root.querySelector<HTMLInputElement>('[data-res-search]');
        search?.addEventListener('input', e => {
            this.query = (e.currentTarget as HTMLInputElement).value;
            if (this.searchTimer) clearTimeout(this.searchTimer);
            this.searchTimer = setTimeout(() => { this.searchTimer = undefined; void this.refresh(); }, 250);
        });
        search?.addEventListener('change', e => {
            if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = undefined; }
            this.query = (e.currentTarget as HTMLInputElement).value;
            void this.refresh();
        });
        this.root.querySelector('[data-res-clear]')?.addEventListener('click', () => {
            if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = undefined; }
            this.query = '';
            void this.refresh();
        });
        this.root.querySelector('[data-res-refresh]')?.addEventListener('click', () => {void this.refresh();});
        this.root.querySelector('[data-res-more]')?.addEventListener('click', () => {void this.refresh(true);});
        this.root.querySelector('[data-res-parent]')?.addEventListener('click', () => this.browse(this.parent!.ref.kind));
        if (this.options.onOpenRoute) this.root.querySelectorAll<HTMLAnchorElement>('[data-res-session]').forEach(link => {
            link.onclick = event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault(); this.options.onOpenRoute!(link.hash);
            };
        });
        this.root.querySelectorAll<HTMLButtonElement>('[data-res-index]').forEach(button => {
            button.addEventListener('click', () => this.activate(button));
        });
    }

    private selectKind(kind: SuperadminResourceKind | ''): void {
        this.kind = kind;
        if (!['kanban-decision', 'kanban-task'].includes(this.kind)) this.parent = undefined;
        void this.refresh();
    }

    private activate(button: HTMLButtonElement): void {
        const item = this.items[Number(button.dataset.resIndex)];
        if (!item) return;
        if (button.hasAttribute('data-res-start-decision')) {
            this.startDecision(button, item);
        } else if (button.dataset.resChild) {
            this.browse(button.dataset.resChild as SuperadminResourceKind, item);
        } else {
            const action = button.dataset.resAction as SuperadminActionName;
            if (item.availableActions.includes(action)) this.propose(item, action, button);
        }
    }

    private startDecision(button: HTMLButtonElement, item: SuperadminResourceSummary): void {
        if (!this.options.canOperate() || !this.options.onStartDecision || !item.availableActions.includes('kanban.decision.create')) return;
        button.disabled = true;
        void this.options.onStartDecision(item.ref.id).catch(error => this.showError(error)).finally(() => {button.disabled = false;});
    }

    private browse(kind: SuperadminResourceKind, parent?: SuperadminResourceSummary): void {
        this.kind = kind;
        this.parent = parent;
        this.query = '';
        void this.refresh();
    }

    private propose(item: SuperadminResourceSummary, action: SuperadminActionName, button: HTMLButtonElement): void {
        if (action === 'kanban.decision.create') {
            button.disabled = true;
            void this.proposeDecision(item).catch(error => this.showError(error)).finally(() => {button.disabled = false;});
            return;
        }
        const params = action === 'kanban.decision.review' ? {accept: button.dataset.resAccept === 'true'} : manualParams(action, item);
        if (!params) return;
        button.disabled = true;
        void this.options.superadmin.proposeAction({action, target: item.ref, params})
            .then(record => this.options.onProposed(record)).catch(error => this.showError(error))
            .finally(() => {button.disabled = false;});
    }

    private async proposeDecision(board: SuperadminResourceSummary): Promise<void> {
        const page = await this.options.superadmin.listResources({kind: 'project', limit: 100});
        const projects = page.items.filter(row => row.source === 'cells' && row.projectId);
        if (!this.root.isConnected || !this.options.canOperate()) return;
        openDecisionProposal(projects, board, async params => {
            if (!this.root.isConnected || !this.options.canOperate()) return;
            const record = await this.options.superadmin.proposeAction({action: 'kanban.decision.create', target: board.ref, params});
            this.options.onProposed(record);
        });
    }

    private showError(error: unknown): void {
        this.error = error instanceof Error ? error.message : String(error);
        this.render();
    }
}

function renderAuditDetails(item: SuperadminResourceSummary): string {
    const fields = Object.entries(item.metadata ?? {}).flatMap(([key, value]) => value === null ? [] : [[key, String(value)] as [string, string]]);
    if (!fields.length) return '';
    return `<details><summary>${escapeHTML(t('superadmin.audit.details'))}</summary>${renderDetailList(fields)}</details>`;
}

function hasManualAction(action: SuperadminActionName): action is Exclude<SuperadminActionName,
    'schedule.pause' | 'schedule.resume' | 'schedule.cancel' | 'schedule.run_now' | 'run.reconcile' | 'run.cancel' | 'run.abandon' | 'kanban.decision.review'> {
    return !['schedule.pause', 'schedule.resume', 'schedule.cancel', 'schedule.run_now', 'run.reconcile', 'run.cancel', 'run.abandon', 'kanban.decision.review'].includes(action);
}

function manualParams(action: SuperadminActionName, item: SuperadminResourceSummary): Record<string, unknown> | undefined {
    if (action === 'session.create' || action === 'schedule.create') {
        const prompt = globalThis.prompt(t('superadmin.resources.enterPrompt'))?.trim();
        if (!prompt) return;
        if (action === 'session.create') return {prompt, ...(item.profileId ? {profileId: item.profileId} : {})};
        return {title: item.title, trigger: {kind: 'once', runAtUtc: new Date(Date.now() + 3600_000).toISOString()}, prompt, unattended: true};
    }
    return {};
}

function openDecisionProposal(projects: SuperadminResourceSummary[], board: SuperadminResourceSummary,
    submit: (params: Record<string, unknown>) => Promise<void>): void {
    const label = (key: Parameters<typeof t>[0]) => escapeHTML(t(key));
    const selected = board.projectId ?? (projects.length === 1 ? projects[0].projectId : undefined);
    const options = projects.map(project => `<option value="${escapeHTML(project.projectId!)}"${project.projectId === selected ? ' selected' : ''}>${escapeHTML(project.title)}</option>`);
    const form = `<form class="superadmin__decision-fields">
        <label>${label('superadmin.confirm.decisionTitle')}<input name="title" required maxlength="8000"></label>
        <label>${label('superadmin.confirm.decisionContent')}<textarea name="content" required maxlength="8000"></textarea></label>
        <label>${label('superadmin.confirm.decisionRationale')}<textarea name="rationale" required maxlength="8000"></textarea></label>
        <label>${label('superadmin.confirm.executionProject')}<select name="projectId"><option value="">${label('kanban.none')}</option>${options.join('')}</select></label>
        <label>${label('kanban.recurrence.mode')}<select name="startMode">
            <option value="automatic">${label('superadmin.confirm.startAfterApproval')}</option>
            <option value="manual">${label('kanban.recurrence.manual')}</option></select></label>
        </form>`;
    new Modal(t('superadmin.action.kanban.decision.create'), form, {
        confirmText: t('superadmin.confirm.previewDecision'), cancelText: t('action.cancel'), closeLabel: t('action.close'),
        onConfirm: async element => {
            const fields = element.querySelector('form')!;
            const data = new FormData(fields), project = fields.querySelector<HTMLSelectElement>('select[name=projectId]')!;
            const manualStart = data.get('startMode') === 'manual', projectId = project.value;
            project.setCustomValidity(!manualStart && !projectId ? t('superadmin.confirm.selectExecutionProject') : '');
            if (!fields.reportValidity()) return false;
            await submit({title: String(data.get('title')).trim(), content: String(data.get('content')).trim(),
                rationale: String(data.get('rationale')).trim(), manualStart, ...(projectId ? {projectId} : {})});
        },
    }).show();
}
