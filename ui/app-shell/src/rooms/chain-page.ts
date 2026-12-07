import {randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomChainChange, RoomChainConfirmation, RoomChainPlan, RoomChainRead,
    RoomChainStage, RoomChainSummary} from '@nestos/app-contracts/services';
import {chainButton, chainElement, confirmStageMembers, RoomChainPlanForm} from './chain-plan';

type ChainBackend = Required<Pick<ApplicationBackend, 'roomChains' | 'changeRoomChain' | 'listRooms' | 'roomTargets' | 'readRoom'>>
    & Pick<ApplicationBackend, 'discussionGroups'>;
type WithScope<T> = T extends unknown ? Omit<T, 'projectId' | 'operationId'> : never;
interface Options {
    projectId: string; chainId?: string; backend: ChainBackend;
    open(id?: string): Promise<void>; title(value: string): void;
}

export class RoomChainPage {
    private readonly element = chainElement('section');
    private readonly body = chainElement('div');
    private readonly status = chainElement('p');
    private readonly continueOperations = new Map<number, string>();
    private form?: RoomChainPlanForm;
    private draft?: {id: string; operationId: string; plan: RoomChainPlan; confirmation: RoomChainConfirmation};
    private timer?: ReturnType<typeof setTimeout>;
    private observer?: MutationObserver;
    private running = false;
    private visible = true;
    private disposed = false;
    private view?: string;

    constructor(private readonly options: Options) {
        this.element.className = 'room-chain-page';
        this.status.setAttribute('role', 'status');
        this.element.append(chainElement('h2', t('room.chain.title')), this.status, this.body);
    }
    async mount(panel: HTMLElement): Promise<void> {
        panel.replaceChildren(this.element);
        await this.activate();
        if (this.disposed || !this.options.chainId) return;
        this.observer = new MutationObserver(this.observe);
        this.observer.observe(panel, {attributes: true, attributeFilter: ['hidden']});
        document.addEventListener('visibilitychange', this.observe);
    }
    async activate(): Promise<void> {
        if (this.disposed || !this.visible || this.form) return;
        await this.action(async () => {
            const result = this.options.chainId
                ? await this.read({kind: 'read', id: this.options.chainId}) : await this.read({kind: 'list'});
            if (this.disposed) return;
            if (result.kind === 'read') this.renderRun(result.run);
            if (result.kind === 'list') this.renderList(result.runs);
        });
    }
    setVisible(visible: boolean): void {
        this.visible = visible;
        this.observe();
    }
    private readonly observe = (): void => {
        clearTimeout(this.timer);
        this.invalidate();
    };
    invalidate(): void {
        if (!document.hidden && !this.element.closest('[hidden]')) void this.activate();
    }
    async destroy(): Promise<void> {
        this.disposed = true; clearTimeout(this.timer); this.observer?.disconnect();
        document.removeEventListener('visibilitychange', this.observe);
        this.element.remove();
    }
    private read(request: WithScope<RoomChainRead>) {
        return this.options.backend.roomChains({...request, projectId: this.options.projectId, operationId: randomUUID()});
    }
    private change(request: WithScope<RoomChainChange>, operationId: string) {
        return this.options.backend.changeRoomChain({...request, projectId: this.options.projectId, operationId});
    }
    private renderList(runs: RoomChainSummary[]): void {
        const list = chainElement('ul');
        for (const run of runs) {
            const row = chainElement('li');
            const completed = run.stages.filter(stage => stage.status === 'completed').length;
            row.append(chainButton(`${run.title} · ${completed}/${run.stages.length}`, () => {
                void this.action(() => this.options.open(run.id));
            }));
            list.append(row);
        }
        const start = chainButton(t('room.chain.new'), () => void this.action(async () => {
            this.form = await RoomChainPlanForm.open(this.options.backend, this.options.projectId, plan => void this.review(plan));
            if (!this.disposed) this.body.replaceChildren(chainButton(t('room.chain.title'), () => this.backToList()), this.form.element);
        }));
        this.body.replaceChildren(start, runs.length ? list : chainElement('p', t('room.chain.empty')));
    }
    private review(plan: RoomChainPlan): Promise<void> {
        return this.action(async () => {
            const result = await this.read({kind: 'preview', plan});
            if (this.disposed || result.kind !== 'preview') return;
            this.draft = {id: randomUUID(), operationId: randomUUID(), plan, confirmation: result.confirmation};
            this.renderConfirmation();
        });
    }
    private renderConfirmation(): void {
        const draft = this.draft!, form = this.form!;
        const submit = chainButton(t('room.chain.confirm'), () => void this.action(async () => {
            const run = await this.change({kind: 'start', id: draft.id, plan: draft.plan, digest: draft.confirmation.digest}, draft.operationId);
            if (!this.disposed) {
                await this.options.open(run.id);
                this.backToList();
            }
        }));
        const begin = () => {
            if (submit.disabled) return false;
            submit.disabled = true;
            return true;
        };
        const previous = chainButton(t('room.chain.edit'), () => {this.body.replaceChildren(form.element);});
        this.body.replaceChildren(chainElement('h3', t('room.chain.members')),
            ...confirmStageMembers(draft.plan, draft.confirmation, form.targets, plan => void this.review(plan), begin), previous, submit);
    }
    private backToList(): void {
        this.form = undefined;
        this.draft = undefined;
        this.body.replaceChildren();
        queueMicrotask(() => this.invalidate());
    }
    private renderRun(run: RoomChainSummary): void {
        this.options.title(run.title);
        clearTimeout(this.timer);
        if (this.visible && run.admitted && run.stages.some(stage => stage.status === 'running' || stage.status === 'pending')
            && !run.stages.some(stage => stage.status === 'blocked' || stage.status === 'waiting'))
            this.timer = setTimeout(() => this.invalidate(), 2500);
        const view = JSON.stringify(run);
        if (this.view === view) return;
        this.view = view;
        const list = chainElement('ol');
        list.append(...run.stages.map((stage, index) => this.stage(run.id, stage, index)));
        this.body.replaceChildren(chainElement('h3', run.title), chainButton(t('room.chain.title'), () => void this.action(() => this.options.open())),
            chainButton(t('room.chain.refresh'), () => this.invalidate()), this.artifact(run.id), list);
        if (!run.admitted) this.body.append(chainButton(t('room.chain.continue'), () => void this.continue(run.id, 0)));
    }
    private stage(id: string, stage: RoomChainStage, index: number): HTMLLIElement {
        const row = chainElement('li'), details = chainElement('details');
        details.append(chainElement('summary', `${stage.title} · ${t(`room.chain.status.${stage.status}`)}`));
        if (stage.errorCode) details.append(chainElement('p', t('room.chain.error', {code: stage.errorCode})));
        if (stage.roomId) details.append(this.transcript(stage.roomId));
        if (stage.board) details.append(this.artifact(id, index));
        if (stage.status === 'waiting') row.append(chainButton(t('room.chain.continue'), () => void this.continue(id, index)));
        row.prepend(details);
        return row;
    }
    private continue(id: string, stage: number): Promise<void> {
        const operationId = this.continueOperations.get(stage) ?? randomUUID();
        this.continueOperations.set(stage, operationId);
        return this.action(async () => {
            this.renderRun(await this.change({kind: 'continue', id, stage}, operationId));
            clearTimeout(this.timer);
            if (this.visible) this.timer = setTimeout(() => this.invalidate(), 750);
        });
    }
    private artifact(id: string, stage?: number): HTMLElement {
        const area = chainElement('div'), content = chainElement('pre');
        const read = (offset?: number) => void this.action(async () => {
            const result = await this.read({kind: 'artifact', id, stage, offset});
            if (result.kind !== 'artifact') return;
            content.textContent += result.text;
            area.replaceChildren(content);
            if (result.nextOffset !== undefined)
                area.append(chainButton(t('room.chain.more'), () => read(result.nextOffset)));
        });
        area.append(chainButton(t(stage === undefined ? 'room.chain.input' : 'room.chain.board'), () => read()));
        return area;
    }
    private transcript(roomId: string): HTMLElement {
        const area = chainElement('div');
        area.append(chainButton(t('room.chain.transcript'), () => void this.action(async () => {
            const room = await this.options.backend.readRoom({projectId: this.options.projectId, roomId, operationId: randomUUID()});
            const messages = chainElement('ol');
            for (const message of room.messages) {
                const line = chainElement('li');
                line.append(chainElement('strong', message.speaker), chainElement('pre', message.text));
                messages.append(line);
            }
            area.replaceChildren(messages);
        })));
        return area;
    }
    private async action(work: () => Promise<unknown>): Promise<void> {
        if (this.running || this.disposed) return;
        this.running = true; this.element.setAttribute('aria-busy', 'true');
        this.status.textContent = '';
        try {await work();}
        catch (error) {
            const code = (error as {code?: string})?.code;
            this.status.textContent = code === 'ROOM_CHAIN_CONFIRMATION_CHANGED' || code === 'ROOM_CHAIN_GROUP_CHANGED'
                ? t('room.chain.changed') : t('room.chain.error', {code: code ?? 'ROOM_CHAIN_FAILED'});
        } finally {this.running = false; this.element.removeAttribute('aria-busy');}
    }
}
