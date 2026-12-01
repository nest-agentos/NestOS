import {isKanbanRecurringRunBoard} from '@nestos/kanban/contracts';
import {KanbanSidebarControls, controlLabel, controlIcon} from './sidebar-controls';
import {kanbanSidebarDeletion} from './sidebar-deletion';
import {ACTION_ICONS, FILE_BROWSER_ICONS, TOOLBOX_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import {kanbanReference, type KanbanBoardSummary, type KanbanClient, type KanbanDecisionSourceSession} from '@nestos/kanban/contracts';
import {createVFSBrowser, type BrowserNode, type VFSBrowser, type WindowManagementOptions} from '@nestos/vfs-ui';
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
    private readonly browser: VFSBrowser;
    private readonly refresh: ViewRefresh;
    private readonly status = document.createElement('p');
    private readonly list = document.createElement('div');
    private loopPicker?: HTMLDialogElement;
    private nodes: BrowserNode[] = [];
    private verificationNodes = new Map<string, BrowserNode>();
    private boards: KanbanBoardSummary[] = [];
    private recurringBoards = new Set<string>();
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
        this.browser = createVFSBrowser({container: this.list, title: t('kanban.title'), searchPlaceholder: t('kanban.search'),
            presentation: nestOSVFSPresentation, appearance: {showTimestamp: false}, selection: false, activateDirectories: true, windowManagement: options.windowManagement,
            deletion: kanbanSidebarDeletion(options.service, async node => {await this.reload(); if (this.selected.split('/').slice(0, 3).join('/') === node.id) await options.navigate('/');}, () => this.reload()),
            source: {get: async id => this.verificationNodes.get(id) ?? this.nodes.find(node => node.id === id),
                children: async parent => {
                    const verification = this.verificationNodes.get(parent + verificationSuffix);
                    return parent === null ? this.nodes : verification ? [verification] : [];
                }, subscribe: () => () => {}},
            onActivate: node => {void this.activate(node).catch(error => this.failure(error));}, onError: error => this.failure(error),
            actions: [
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
            ]});
        this.refresh = new ViewRefresh({visible: () => this.visible && !this.closed, run: () => this.load(), report: error => this.failure(error)});
    }
    async start(prepared?: readonly KanbanBoardSummary[]): Promise<void> {
        if(prepared)this.prepare(prepared);else await this.reload(); if (this.closed) return;
        await this.browser.start(); this.started = true; this.select(this.selected, true);
    }
    prepare(boards:readonly KanbanBoardSummary[]):void {
        if(this.closed)return;
        this.recurringBoards=new Set(boards.filter(isKanbanRecurringRunBoard).map(board=>'/board/'+encodeURIComponent(board.id)));
        this.boards=boards.filter(board=>!isKanbanRecurringRunBoard(board));this.controls?.update(this.boards);this.options.catalogChanged?.(boards);
        const service = this.options.service, hasVerification = !!service?.batchVerification;
        this.nodes = this.boards.map(board => nodeForBoard(board, !!service?.previewDeletion && !!service?.deleteBoard, hasVerification));
        this.verificationNodes.clear();
        if(hasVerification) for(const board of this.nodes) {
            const id = board.id + verificationSuffix;
            this.verificationNodes.set(id, {id, parentId: board.id, kind: 'file',
                label: t('kanban.batchVerification.title'), icon: ACTION_ICONS.clock, fileDetails: false});
        }
        this.nodes.push({id:LOOP_BOARD_PATH, parentId:null, kind:'file', label:t('kanban.loops'), icon:ACTION_ICONS.kanbanView, fileDetails:false, deletable:false});
    }
    openSettings(boardId?:string):void {this.controls?.open(this.boards,boardId);}
    select(path: string, initial = false): void {
        const previous = this.selected;
        this.selected = path;
        const board = boardPath(path), verification = board + verificationSuffix;
        const loop = /^\/board\/[^/]+\/@loop(?:-draft)?\//.test(path) || this.recurringBoards.has(board);
        const hasVerification = !loop && this.verificationNodes.has(verification);
        const onVerification = hasVerification && inResource(path, verification);
        if(this.started && hasVerification && (initial || boardPath(previous) !== board || onVerification && !inResource(previous, verification))) {
            this.browser.expand(board);
        }
        const id = loop ? LOOP_BOARD_PATH : onVerification ? verification : board;
        this.browser.select(onVerification || this.nodes.some(node => node.id === id) ? [id] : []);
    }
    invalidate(): void {this.generation++; this.refresh.mark('kanban.committed');}
    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) this.refresh.pause(); else if (this.started&&this.refresh.dirty) void this.refresh.flush();
    }
    destroy(): void {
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
        const direct = node.id === LOOP_BOARD_PATH || this.verificationNodes.has(node.id);
        return this.options.navigate(direct ? node.id : node.id + '/@decision');
    }
    private targetBoard(node?: BrowserNode | null): KanbanBoardSummary | undefined {
        if(node && this.verificationNodes.has(node.id)) return;
        const path = boardPath(node?.id ?? this.selected);
        return this.boards.find(board => `/board/${encodeURIComponent(board.id)}` === path);
    }
    private executionActions(): import('@nestos/vfs-ui').BrowserAction[] {
        return (['pause', 'resume'] as const).map(action => ({id: 'execution-' + action, label: controlLabel(action), iconHTML: action === 'pause' ? ACTION_ICONS.pause : ACTION_ICONS.run, placements: ['toolbar', 'menu'],
            state: context => {const board = this.targetBoard(context.target); return {visible: !!this.controls && !!board && !board.lifecycle && !!board.executionControl?.paused === (action === 'resume'), enabled: !!board && !['pausing', 'resuming'].includes(board.executionPhase ?? '')};},
            run: async context => {const board = this.targetBoard(context.target); if (board) await this.controls?.toggle(board);}}));
    }
    private reload(): Promise<void> {this.generation++; this.refresh.mark('manual', false); return this.refresh.flush();}
    private async load(): Promise<void> {
        const operationId = randomUUID(), started = performance.now(), generation = this.generation;
        try {
            const boards = await this.options.service?.catalog() ?? [];
            if (this.closed || !this.visible || generation !== this.generation) {this.refresh.mark('interrupted'); return;}
            this.prepare(boards);
            if (this.started) await this.browser.refresh();
            if (this.closed) return;
            this.select(this.selected); this.status.hidden = true;
            log.debug('catalog.load', {operationId, stage: 'catalog', result: 'success', count: boards.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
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
function inResource(path: string, id: string): boolean {return path === id || path.startsWith(id + '/');}
function nodeForBoard(board: KanbanBoardSummary, deletable: boolean, hasVerification: boolean): BrowserNode {
    return {id: `/board/${encodeURIComponent(board.id)}`, parentId: null, kind: hasVerification ? 'directory' : 'file', label: board.title,
        description: kanbanReference(board) + ' · ' + controlLabel(board.executionPhase ?? 'automatic'), icon: controlIcon(board.executionPhase ?? 'automatic'), deletable, fileDetails: false, titleLayout: 'stacked'};
}
function safeCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'KANBAN_NAVIGATION_FAILED';
}
