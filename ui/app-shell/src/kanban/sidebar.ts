import {KanbanSidebarControls, controlLabel, controlIcon} from './sidebar-controls';
import {kanbanSidebarDeletion} from './sidebar-deletion';
import {ACTION_ICONS, FILE_BROWSER_ICONS, TOOLBOX_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import {isKanbanRecurringRunBoard, kanbanReference, type KanbanBoardSummary, type KanbanClient, type KanbanDecisionSourceSession} from '@nestos/kanban/contracts';
import {createVFSNavigation, type BrowserAction, type BrowserNode, type VFSNavigation, type WindowManagementOptions} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {LOOP_BOARD_PATH} from '@nestos/kanban-ui';
import {ViewRefresh} from '../lifecycle/view-refresh';

interface Options {
    container: HTMLElement; service?: KanbanClient;
    navigate(path: string): Promise<void>;
    create(): Promise<void>;
    createDecision(boardId: string, recurringOnly: boolean, source?: KanbanDecisionSourceSession): Promise<void>;
    report(error: unknown): void;
    catalogChanged?(boards: readonly KanbanBoardSummary[]): void;
    windowManagement?: WindowManagementOptions;
}
const log = createModuleLogger('kanban-sidebar');
const verificationSuffix = '/@verification';

/** One logical resource browser per workspace, independent of editor windows. */
export class KanbanSidebar {
    private readonly browser: VFSNavigation;
    private readonly refresh: ViewRefresh;
    private readonly status = document.createElement('p');
    private readonly list = document.createElement('div');
    private loopPicker?: HTMLDialogElement;
    private catalog?: ReturnType<typeof projectBoards>['catalog'];
    private readonly controls?: KanbanSidebarControls;
    private visible = true;
    private closed = false;
    private started = false;
    private selected = '';
    private generation = 0;
    constructor(private readonly options: Options) {
        if (options.service) this.controls = new KanbanSidebarControls(options.service, () => this.reload(), error => this.failure(error));
        this.list.className = 'kanban-sidebar__list'; this.status.setAttribute('role', 'alert'); this.status.hidden = true;
        options.container.classList.add('kanban-sidebar'); options.container.append(this.status, this.list);
        this.browser = createVFSNavigation({container: this.list, title: t('kanban.title'), searchPlaceholder: t('kanban.search'),
            presentation: nestOSVFSPresentation, appearance: {showTimestamp: false}, selection: false, activateDirectories: true, windowManagement: options.windowManagement,
            deletion: kanbanSidebarDeletion(options.service, async node => {await this.reload(); if (boardPath(this.selected) === node.id) await options.navigate('/');}, () => this.reload()),
            onUserActivate: node => {void this.activate(node).catch(error => this.failure(error));},
            onError: error => this.failure(error), actions: this.actions(),
        });
        this.refresh = new ViewRefresh({visible: () => this.visible && !this.closed, run: () => this.load(), report: error => this.failure(error)});
    }
    private actions(): BrowserAction[] {
        const {options} = this;
        return [
            {id: 'execution-settings', label: controlLabel('settings'), iconHTML: TOOLBOX_ICONS.settings, placements: ['toolbar', 'menu'], state: () => ({visible: !!this.controls, enabled: !!this.controls}), run: async context => this.openSettings(this.targetBoard(context.target)?.id)},
            ...this.executionActions(),
            {id:'batch-verification',label:t('kanban.batchVerification.title'),iconHTML:ACTION_ICONS.clock,placements:['menu','toolbar'],
                state:({target})=>({visible:!!options.service?.batchVerification&&(!target||this.targetBoard(target)!==undefined),enabled:!!this.targetBoard(target)}),
                run:async({target})=>{const board=this.targetBoard(target);if(board)await options.navigate('/board/'+encodeURIComponent(board.id)+verificationSuffix);}},
            {id: 'create-decision', label: t('kanban.createDecision'), iconHTML: FILE_BROWSER_ICONS.addFile, placements: ['menu'],
                state: ({target}) => {
                    const board = target && this.targetBoard(target);
                    return {visible: !!board && !!options.service?.startRecordConversation, enabled: !!board && !board.lifecycle};
                },
                run: async ({target}) => {
                    const board = target && this.targetBoard(target);
                    if (board && !board.lifecycle) await options.createDecision(board.id, false);
                }},
            {id: 'create-loop', label: t('kanban.newLoopDecision'), iconHTML: FILE_BROWSER_ICONS.addFile, placements: ['menu'],
                state: ({target}) => ({visible: target?.id === LOOP_BOARD_PATH && !!options.service?.startRecordConversation,
                    enabled: this.boards.some(board => !board.lifecycle)}),
                run: () => this.openLoopCreation()},
            {id: 'create', label: t('kanban.newBoard'), iconHTML: FILE_BROWSER_ICONS.addFile, placements: ['toolbar'], run: () => options.create()},
            {id: 'refresh', label: t('kanban.refresh'), iconHTML: ACTION_ICONS.refreshView, placements: ['toolbar'], run: () => this.reload()},
        ];
    }
    async start(initial?: readonly KanbanBoardSummary[]): Promise<void> {
        if (initial && !this.catalog && !this.refresh.dirty) await this.prepare(initial);
        if (!this.catalog || this.refresh.dirty) await this.reload();
        if (this.closed) return;
        await this.browser.start();
        if (this.closed) return;
        this.started = true;
        this.select(this.selected, true);
    }
    prepare(boards: readonly KanbanBoardSummary[]): Promise<void> {
        this.generation++;
        return this.applyCatalog(boards);
    }
    private async applyCatalog(boards: readonly KanbanBoardSummary[]): Promise<void> {
        if (this.closed) return;
        const {catalog, items} = projectBoards(boards, this.options.service);
        const reveal = !this.catalog?.boards.has(boardPath(this.selected));
        this.catalog = catalog;
        this.controls?.update(this.boards);
        this.options.catalogChanged?.(boards);
        await this.browser.setItems(items);
        if (this.closed || this.catalog !== catalog) return;
        this.status.hidden = true;
        this.select(this.selected, reveal);
    }
    private get boards(): KanbanBoardSummary[] {return [...this.catalog?.boards.values() ?? []];}
    openSettings(boardId?:string):void {this.controls?.open(this.boards,boardId);}
    select(path: string, initial = false): void {
        const previous = this.selected;
        this.selected = path;
        if (!this.started || this.closed) return;
        const board = boardPath(path);
        if (isLoop(path, board) || this.catalog?.recurring.has(board)) {
            this.browser.select([LOOP_BOARD_PATH]); return;
        }
        if (!this.catalog?.boards.has(board)) {this.browser.select([]); return;}
        this.browser.select([this.boardSelection(board, previous, initial)]);
    }
    private boardSelection(board: string, previous: string, initial: boolean): string {
        if (!this.options.service?.batchVerification) return board;
        const verification = board + verificationSuffix, onVerification = inResource(this.selected, verification);
        if (initial || boardPath(previous) !== board || onVerification && !inResource(previous, verification)) this.browser.expand(board);
        return onVerification ? verification : board;
    }
    invalidate(): void {this.generation++; this.refresh.mark('kanban.committed');}
    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) this.refresh.pause(); else if (this.started&&this.refresh.dirty) void this.refresh.flush();
    }
    destroy(): void {
        if (this.closed) return;
        this.closed = true; this.loopPicker?.remove(); this.controls?.destroy(); void this.refresh.close(); this.browser.destroy(); this.status.remove(); this.list.remove();
        this.options.container.classList.remove('kanban-sidebar');
    }
    async openLoopCreation(source?: KanbanDecisionSourceSession): Promise<void> {
        const boards = this.boards.filter(board => !board.lifecycle);
        if (boards.length === 1) return this.options.createDecision(boards[0].id, true, ...(source ? [source] as const : []));
        if (!boards.length) throw Object.assign(new Error(t('kanban.emptyBoards')), {code:'BOARD_NOT_FOUND'});
        if (this.loopPicker) return;
        const dialog = document.createElement('dialog'), form = document.createElement('form');
        const label = document.createElement('label'), select = document.createElement('select');
        const cancel = document.createElement('button'), submit = document.createElement('button');
        dialog.setAttribute('aria-label', t('kanban.newLoopDecision'));
        label.append(t('kanban.boardName'), select);
        for (const board of boards) select.add(new Option(board.title, board.id));
        cancel.type = 'button'; cancel.textContent = t('kanban.deleteCancel');
        submit.textContent = t('kanban.newLoopDecision');
        form.append(label, cancel, submit); dialog.append(form);
        dialog.addEventListener('close', () => {dialog.remove(); this.loopPicker = undefined;}, {once: true});
        cancel.addEventListener('click', () => dialog.close());
        form.addEventListener('submit', event => {
            event.preventDefault();
            const board = this.boards.find(value => value.id === select.value && !value.lifecycle);
            dialog.close();
            if (board) void this.options.createDecision(board.id, true, ...(source ? [source] as const : [])).catch(error => this.failure(error));
        });
        this.options.container.append(dialog); this.loopPicker = dialog; dialog.showModal();
    }
    private async activate(node: BrowserNode): Promise<void> {
        const direct = node.id === LOOP_BOARD_PATH || node.parentId !== null;
        return this.options.navigate(direct ? node.id : node.id + '/@decision');
    }
    private targetBoard(node?: BrowserNode | null): KanbanBoardSummary | undefined {
        return this.catalog?.boards.get(node?.id ?? boardPath(this.selected));
    }
    private executionActions(): BrowserAction[] {
        return (['pause', 'resume'] as const).map(action => ({id: 'execution-' + action, label: controlLabel(action), iconHTML: action === 'pause' ? ACTION_ICONS.pause : ACTION_ICONS.run, placements: ['toolbar', 'menu'],
            state: context => {const board = this.targetBoard(context.target); return {visible: !!this.controls && !!board && !board.lifecycle && !!board.executionControl?.paused === (action === 'resume'), enabled: !!board && !['pausing', 'resuming'].includes(board.executionPhase ?? '')};},
            run: async context => {const board = this.targetBoard(context.target); if (board) await this.controls?.toggle(board);}}));
    }
    private reload(): Promise<void> {this.generation++; this.refresh.mark('manual', false); return this.refresh.flush();}
    private current(generation: number): boolean {return !this.closed && this.visible && this.generation === generation;}
    private async load(): Promise<void> {
        const operationId = randomUUID(), started = performance.now(), generation = this.generation;
        try {
            const boards = await this.options.service?.catalog() ?? [];
            if (!this.current(generation)) return;
            await this.applyCatalog(boards);
            if (!this.current(generation)) return;
            log.debug('catalog.load', {operationId, stage: 'catalog', result: 'success', count: boards.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (!this.current(generation)) return;
            const code = safeCode(error);
            log.warn('catalog.load', {operationId, stage: 'catalog', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private failure(error: unknown): void {
        if (this.closed) return;
        const code = safeCode(error), key = `kanban.errors.${code}` as Parameters<typeof t>[0], message = t(key);
        this.status.textContent = message === key ? `${t('kanban.failed')} (${code})` : message; this.status.hidden = false;
        this.options.report(Object.assign(new Error(this.status.textContent!), {code}));
    }
}
function boardPath(path: string): string {return path.split('/').slice(0, 3).join('/');}
function isLoop(path: string, board: string): boolean {return board === LOOP_BOARD_PATH || /^\/board\/[^/]+\/@loop(?:-draft)?\//.test(path);}
function inResource(path: string, id: string): boolean {return path === id || path.startsWith(id + '/');}
function projectBoards(boards: readonly KanbanBoardSummary[], service?: KanbanClient) {
    const visible = new Map<string, KanbanBoardSummary>(), recurring = new Set<string>();
    const items: BrowserNode[] = [];
    const deletable = !!service?.previewDeletion && !!service.deleteBoard;
    for (const board of boards) {
        const id = '/board/' + encodeURIComponent(board.id);
        if (isKanbanRecurringRunBoard(board)) {recurring.add(id); continue;}
        visible.set(id, board);
        items.push(nodeForBoard(id, board, deletable, !!service?.batchVerification));
        if (service?.batchVerification) items.push({id: id + verificationSuffix, parentId: id, kind: 'file',
            label: t('kanban.batchVerification.title'), icon: ACTION_ICONS.clock, fileDetails: false});
    }
    items.push({id: LOOP_BOARD_PATH, parentId: null, kind: 'file', label: t('kanban.loops'), icon: ACTION_ICONS.kanbanView, fileDetails: false, deletable: false});
    return {catalog: {boards: visible, recurring}, items};
}
function nodeForBoard(id: string, board: KanbanBoardSummary, deletable: boolean, hasVerification: boolean): BrowserNode {
    return {id, parentId: null, kind: hasVerification ? 'directory' : 'file', label: board.title,
        description: kanbanReference(board) + ' · ' + controlLabel(board.executionPhase ?? 'automatic'), icon: controlIcon(board.executionPhase ?? 'automatic'), deletable, fileDetails: false, titleLayout: 'stacked'};
}
function safeCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'KANBAN_NAVIGATION_FAILED';
}
