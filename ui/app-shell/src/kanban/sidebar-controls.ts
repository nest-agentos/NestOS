import type {KanbanBoardSettings} from '@nestos/app-settings/board-settings';
import {ACTION_ICONS, CHAT_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import type {KanbanBoardSummary, KanbanClient, KanbanCommand} from '@nestos/kanban/contracts';

const log = createModuleLogger('kanban-sidebar-controls');
export const controlLabel = (key: string) => t(`kanban.boardControl.${key}` as Parameters<typeof t>[0]);
type Command = Extract<KanbanCommand, {type: 'set-board-control'}>;
export const controlIcon = (phase: string) => ['paused', 'pausing', 'waiting-deletion', 'cancelling', 'cancelled'].includes(phase) ? ACTION_ICONS.pause : phase === 'manual' ? CHAT_ICONS.edit : phase === 'error' ? ACTION_ICONS.info : ACTION_ICONS.run;
const boardPhase = (board: KanbanBoardSummary) => board.executionPhase ?? (board.executionControl?.paused ? 'paused' : board.executionControl?.mode ?? 'automatic');
const boardMode = (board: KanbanBoardSummary) => board.executionControl?.mode ?? (board.executionPhase === 'manual' ? 'manual' : 'automatic');

/** Scope is explicit; each board is revision checked and partial failures are retained. */
export class KanbanSidebarControls {
    private dialog?: HTMLDialogElement;
    private releaseDialog?:()=>void;
    private render?: (boards: KanbanBoardSummary[]) => void;
    private busy = false;
    private settings?:KanbanBoardSettings;
    private boards:KanbanBoardSummary[]=[];
    private closed = false;
    constructor(private readonly service: KanbanClient, private readonly changed: () => Promise<void>, private readonly report: (error: unknown) => void) {}
    open(boards: KanbanBoardSummary[], selected?: string): void {
        if (this.dialog) {this.dialog.focus(); return;}
        this.boards=boards;
        const dialog = document.createElement('dialog'), title = document.createElement('h2');
        dialog.className = 'kanban-sidebar-controls'; dialog.setAttribute('aria-label', controlLabel('settings')); title.textContent = controlLabel('settings');
        const close = document.createElement('button'); close.type = 'button'; close.className = 'kanban-sidebar-controls__close'; close.textContent = t('action.close'); close.onclick = () => this.closeSettings();
        const header = document.createElement('header'); header.append(title, close);
        const scopeRow = document.createElement('label'); scopeRow.className = 'kanban-sidebar-controls__scope';
        const scopeLabel = document.createElement('span'); scopeLabel.textContent = controlLabel('scope');
        const scope = document.createElement('select'); scope.setAttribute('aria-label', controlLabel('scope')); scope.dataset.settingsScope = '';
        scope.append(new Option(controlLabel('all'), '*'));
        boards.forEach(board => scope.append(new Option(board.title, board.id))); scope.value = selected ?? '*';
        scopeRow.append(scopeLabel, scope);
        const section = document.createElement('section'); section.className = 'kanban-sidebar-controls__section';
        const sectionHead = document.createElement('div'); sectionHead.className = 'kanban-sidebar-controls__section-head';
        const execution = document.createElement('h3'); execution.textContent = controlLabel('execution');
        const badge = document.createElement('span'); badge.className = 'kanban-sidebar-controls__phase'; badge.hidden = true;
        sectionHead.append(execution, badge);
        const state = document.createElement('p'); state.className = 'kanban-sidebar-controls__status'; state.setAttribute('role', 'status');
        const buttons = this.actions(boards, scope, state);
        this.bindState(boards, scope, state, badge, buttons);
        section.append(sectionHead, buttons, state);
        dialog.append(header, scopeRow, section); document.body.append(dialog); this.dialog = dialog;
        const origin = document.activeElement;
        dialog.addEventListener('cancel', event => {if (this.busy) event.preventDefault();});
        this.releaseDialog=()=>{if(this.dialog!==dialog)return;this.settings?.element.remove();dialog.remove();this.dialog=undefined;this.render=undefined;this.releaseDialog=undefined;if(origin instanceof HTMLElement&&origin.isConnected)origin.focus();};
        dialog.addEventListener('close',this.releaseDialog,{once:true});
        dialog.showModal();
        void this.attachSettings(dialog,scope).catch(error=>{if(this.dialog===dialog)this.report(error);});
    }
    private async attachSettings(dialog:HTMLDialogElement,scope:HTMLSelectElement){
        const {KanbanBoardSettings}=await import('@nestos/app-settings/board-settings');
        if(this.closed||this.dialog!==dialog)return;
        const settings=this.settings??=new KanbanBoardSettings(this.service,this.changed,()=>this.closeSettings(),busy=>{this.busy=busy;this.dialog?.querySelectorAll<HTMLSelectElement|HTMLButtonElement>('header button,[data-settings-scope]').forEach(input=>{input.disabled=busy;});this.render?.(this.boards);});
        const updateSettings=()=>{void settings.select(scope.value==='*'?undefined:scope.value);};scope.addEventListener('change',updateSettings);updateSettings();
        dialog.append(settings.element);
    }
    private closeSettings():void {this.dialog?.close();this.releaseDialog?.();}
    private actions(boards: KanbanBoardSummary[], scope: HTMLSelectElement, state: HTMLElement): HTMLElement {
        const buttons = document.createElement('div'); buttons.className = 'kanban-sidebar-controls__actions';
        const segment = document.createElement('div'); segment.className = 'kanban-sidebar-controls__segment'; segment.setAttribute('role', 'group'); segment.setAttribute('aria-label', controlLabel('execution'));
        const makeButton = (key: string, icon: string, command: Command) => {
            const button = document.createElement('button'); button.type = 'button'; button.innerHTML = icon;
            button.dataset.boardControl = key; button.append(document.createTextNode(controlLabel(key)));
            button.onclick = () => {void this.apply(scope.value === '*' ? boards : boards.filter(board => board.id === scope.value), command, state, buttons);};
            return button;
        };
        segment.append(makeButton('automatic', ACTION_ICONS.run, {type: 'set-board-control', mode: 'automatic'}), makeButton('manual', CHAT_ICONS.edit, {type: 'set-board-control', mode: 'manual'}));
        buttons.append(segment, makeButton('pause', ACTION_ICONS.pause, {type: 'set-board-control', paused: true}), makeButton('resume', ACTION_ICONS.run, {type: 'set-board-control', paused: false}));
        return buttons;
    }
    private bindState(boards: KanbanBoardSummary[], scope: HTMLSelectElement, state: HTMLElement, badge: HTMLElement, buttons: HTMLElement): void {
        this.render = fresh => {
            boards.forEach(board => {const next = fresh.find(entry => entry.id === board.id); if (next) Object.assign(board, next);});
            const targets = scope.value === '*' ? boards : boards.filter(board => board.id === scope.value);
            const single = targets.length === 1 ? targets[0] : undefined;
            if (single) {
                const phase = boardPhase(single);
                badge.hidden = false; badge.dataset.boardPhase = phase; badge.textContent = controlLabel(phase);
                if (!this.busy) state.textContent = '';
            } else {
                badge.hidden = true; badge.removeAttribute('data-board-phase'); badge.textContent = '';
                if (!this.busy) state.textContent = targets.map(board => board.title + ': ' + controlLabel(boardPhase(board))).join('\n');
            }
            const paused = targets.length > 0 && targets.every(board => board.executionControl?.paused);
            const allAuto = targets.length > 0 && targets.every(board => boardMode(board) === 'automatic');
            const allManual = targets.length > 0 && targets.every(board => boardMode(board) === 'manual');
            buttons.querySelectorAll<HTMLButtonElement>('[data-board-control]').forEach(button => {
                const key = button.dataset.boardControl;
                if (key === 'automatic' || key === 'manual') button.setAttribute('aria-pressed', String(key === 'automatic' ? allAuto : allManual));
                button.hidden = key === 'pause' ? paused : key === 'resume' ? !targets.some(board => board.executionControl?.paused) : false;
                button.disabled = this.busy || !targets.length || targets.some(board => !!board.lifecycle) || targets.some(board => ['pausing', 'resuming'].includes(board.executionPhase ?? '')) && (key === 'pause' || key === 'resume');
            });
        };
        scope.onchange = () => this.render?.(boards); this.render(boards);
    }
    update(boards: KanbanBoardSummary[]): void {this.boards=boards;this.render?.(boards);}
    async toggle(board: KanbanBoardSummary): Promise<void> {await this.apply([board], {type: 'set-board-control', paused: !board.executionControl?.paused});}
    destroy(): void {this.closed = true; this.closeSettings();this.settings?.destroy();}
    private async apply(boards: KanbanBoardSummary[], command: Command, state?: HTMLElement, buttons?: HTMLElement): Promise<void> {
        if (this.busy || this.closed) return; this.busy = true;
        this.dialog?.setAttribute('aria-busy', 'true');
        const inputs=[...this.dialog?.querySelectorAll<HTMLSelectElement|HTMLButtonElement>('select,button')??[]].map(input=>({input,disabled:input.disabled}));
        inputs.forEach(({input})=>{input.disabled=true;});
        buttons?.querySelectorAll('button').forEach(button => {button.disabled = true;});
        if (state) state.textContent = controlLabel('processing');
        const failures: string[] = [];
        try {
            for (const board of boards) {
                const operationId = randomUUID(), started = performance.now();
                try {
                    const result=await this.service.execute(board.id, {operationId, expectedRevision: board.revision, command});
                    this.settings?.observeControl(result,board.revision);
                    log.debug('board.control', {operationId, boardId: board.id, stage: 'commit', result: 'success', durationMs: Math.round(performance.now() - started)});
                } catch (error) {
                    const raw = (error as {code?: unknown})?.code, code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'KANBAN_OPERATION_FAILED';
                    failures.push(board.title + ': ' + code);
                    log.warn('board.control', {operationId, boardId: board.id, stage: 'commit', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
                }
            }
            await this.changed();
            if (!this.closed && state) state.textContent = failures.length ? failures.join('\n') : boards.map(board => board.title + ': ' + controlLabel(board.executionPhase ?? 'automatic')).join('\n');
            if (failures.length) this.report(Object.assign(new Error(failures.join('\n')), {code: 'BOARD_CONTROL_PARTIAL_FAILURE'}));
        } catch (error) {this.report(error); if (!this.closed && state) state.textContent = controlLabel('refreshFailed');}
        finally {this.busy = false; inputs.forEach(({input,disabled})=>{input.disabled=disabled;}); this.dialog?.removeAttribute('aria-busy'); this.render?.(boards); if (failures.length && state) state.textContent = failures.join('\n');}
    }
}
