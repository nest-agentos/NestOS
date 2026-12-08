import {randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomChainConfirmation, RoomChainPlan, RoomChainSource, RoomChainStageDraft,
    RoomMember, RoomTarget} from '@nestos/app-contracts/services';
import {defaultDiscussionGroups} from './catalog';

type Catalog = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets'>> & Pick<ApplicationBackend, 'discussionGroups'>;
interface Choice {label: string; category: string; source: RoomChainSource}
type FormMode='sequence'|'append'|'discussion';
export const chainElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
};
export function chainButton(label: string, action: () => void): HTMLButtonElement {
    const button = chainElement('button', label);
    button.type = 'button'; button.onclick = action;
    return button;
}
export function label(text: string, control: HTMLElement): HTMLLabelElement {
    const element = chainElement('label');
    element.append(chainElement('span', text), control);
    return element;
}

async function chainChoices(backend: Catalog, projectId: string) {
    const [rooms, targets, catalog] = await Promise.all([backend.listRooms(projectId), backend.roomTargets(projectId),
        backend.discussionGroups?.({kind: 'catalog', operationId: randomUUID()})]);
    const defaultTarget = targets.find(target => target.kind === 'connection' && target.isDefault)
        ?? targets.find(target => target.kind === 'connection');
    const saved = new Set(catalog?.kind === 'catalog' ? catalog.entries.map(row => row.id) : []);
    const current = rooms.filter(room => room.archivedAt === undefined);
    const choices: Choice[] = current.map(room => {
        const repeated = current.some(other => other.id !== room.id && other.title === room.title);
        const stamp = room.updatedAt && new Date(room.updatedAt).toLocaleString();
        return {label: repeated ? [room.title, stamp, room.id.slice(0, 8)].filter(Boolean).join(' · ') : room.title,
            category: t('room.chain.projectRooms'), source: {kind: 'room', id: room.id}};
    });
    if (catalog?.kind === 'catalog') for (const row of catalog.entries) if (row.group) choices.push({
        label: row.group.name, category: t('room.chain.groups'), source: {kind: 'group', id: row.id, revision: row.revision},
    });
    if (defaultTarget) for (const {id, group} of defaultDiscussionGroups()) if (!saved.has(id)) choices.push({
        label: group.name, category: t('room.chain.groups'), source: {kind: 'template', id,
            settings: {...group.settings, title: group.name, members: group.roles.map(role => ({
                ...role, target: {kind: defaultTarget.kind, id: defaultTarget.id},
            }))}},
    });
    return {choices, targets};
}

export class RoomChainPlanForm {
    readonly element = chainElement('form');
    readonly policy={maxDepth:1,maxConcurrency:1,rootTokenBudget:131072,wallClockTimeoutMs:86400000,approvalTimeoutMs:3600000};
    private readonly title = chainElement('input');
    private readonly input = chainElement('textarea');
    private readonly rows = chainElement('div');
    private readonly selections: Array<{choice: number; checkpoint: boolean; query?: string}> = [];
    private readonly add = chainButton(t('room.chain.add'), () => {
        this.selections.push({choice: -1, checkpoint: false}); this.render();
    });
    private constructor(private readonly choices: Choice[], readonly targets: RoomTarget[],
        preview: (plan: RoomChainPlan) => void,private readonly flexible:boolean,private readonly mode:FormMode) {
        this.selections.push({choice:-1,checkpoint:false});
        if (mode==='sequence') this.selections.push({choice:-1,checkpoint:false});
        this.title.required = true; this.title.maxLength = 160;
        this.input.required = true; this.input.maxLength = 120_000; this.input.rows = 5;
        const submit = chainElement('button', t(mode==='discussion'?'room.beginDiscussion':'room.chain.preview')); submit.type = 'submit';
        if (mode!=='append') this.element.append(label(t(mode==='discussion'?'room.discussionTopic':'room.chain.name'),this.title));
        if (mode==='sequence') this.element.append(label(t('room.chain.input'),this.input));
        this.element.append(this.rows);
        if (mode!=='discussion') this.element.append(this.add);
        if (mode==='sequence' && flexible) this.element.append(this.policyEditor());
        this.element.append(submit);
        this.element.onsubmit = event => {
            event.preventDefault();
            if (this.selections.some(row => !this.choices[row.choice])) return;
            preview({title: this.title.value.trim(), input: mode==='discussion'?this.title.value.trim():this.input.value, stages: this.selections.map(({choice, checkpoint}) =>
                ({source: this.choices[choice]!.source, checkpoint}))});
        };
        this.render();
    }
    static async open(backend: Catalog, projectId: string, preview: (plan: RoomChainPlan) => void,flexible=false,mode:FormMode='sequence') {
        const {choices, targets} = await chainChoices(backend, projectId);
        return new RoomChainPlanForm(choices, targets, preview,flexible,mode);
    }
    private policyEditor() {
        const details=chainElement('details');details.append(chainElement('summary',t('room.workflow.policy')));
        for (const [key,unit] of Object.entries({maxDepth:1,maxConcurrency:1,rootTokenBudget:1,wallClockTimeoutMs:60000,approvalTimeoutMs:60000})) {
            const field=key as keyof typeof this.policy,input=chainElement('input');
            input.type='number';input.min=key==='maxDepth'?'0':'1';input.step='1';input.required=true;input.value=String(this.policy[field]/unit);
            input.oninput=()=>{this.policy[field]=input.valueAsNumber*unit;};
            details.append(label(t(`room.workflow.policy.${field}`),input));
        }
        return details;
    }
    requireInput(required:boolean) {this.input.required=required;}
    private render(): void {
        this.add.disabled = this.selections.length >= (this.mode==='append'?7:8);
        this.rows.replaceChildren(...this.selections.map((row, index) => this.stage(row, index)));
    }
    private stage(row: RoomChainPlanForm['selections'][number], index: number): HTMLFieldSetElement {
        const field = chainElement('fieldset'), select = chainElement('select'), checkpoint = chainElement('input');
        const search = chainElement('input'); search.type = 'search'; search.value = row.query ?? '';
        select.required = true;
        const options = () => this.renderChoices(select, row.choice, search.value);
        options();
        search.oninput = () => {row.query = search.value; options();};
        select.onchange = () => {row.choice = select.value ? Number(select.value) : -1;};
        checkpoint.type = 'checkbox'; checkpoint.checked = row.checkpoint;
        checkpoint.onchange = () => {row.checkpoint = checkpoint.checked;};
        if (this.mode!=='discussion') field.append(chainElement('legend', t('room.chain.stage', {number: index+(this.mode==='append'?2:1)})));
        field.append(label(t('room.chain.search'), search), label(t('room.chain.choose'), select));
        if (this.mode==='append' || index > 0) field.append(label(t('room.chain.checkpoint'), checkpoint));
        if (this.selections.length > (this.flexible || this.mode==='append'?1:2)) field.append(chainButton(t('room.chain.remove'), () => {this.selections.splice(index, 1); this.render();}));
        return field;
    }
    private renderChoices(select: HTMLSelectElement, selected: number, query: string): void {
        select.replaceChildren(new Option(t('room.chain.choose'), ''));
        const needle = query.normalize('NFKC').trim().toLowerCase();
        const groups = new Map<string, HTMLOptGroupElement>();
        this.choices.forEach((choice, index) => {
            if (index !== selected && !choice.label.normalize('NFKC').toLowerCase().includes(needle)) return;
            let group = groups.get(choice.category);
            if (!group) {
                group = chainElement('optgroup'); group.label = choice.category;
                groups.set(choice.category, group); select.append(group);
            }
            group.append(new Option(choice.label, String(index)));
        });
        select.value = selected < 0 ? '' : String(selected);
    }
}

export function confirmStageMembers(plan: RoomChainPlan, confirmation: RoomChainConfirmation, targets: RoomTarget[],
    review: (plan: RoomChainPlan) => void, beginEdit: () => boolean): HTMLElement[] {
    return confirmation.stages.map((stage, index) => {
        const field = chainElement('fieldset'), members = chainElement('ul');
        const drafts = stage.settings.members.map(member => structuredClone(member));
        let editing = false;
        const render = () => members.replaceChildren(...drafts.map((member, memberIndex) => editing
            ? editMember(member, targets, () => {drafts.splice(memberIndex, 1); render();})
            : showMember(member, stage.targets[memberIndex])));
        const toggle = chainButton(t('room.chain.editMembers'), () => {
            if (!beginEdit()) return;
            editing = true; toggle.hidden = true; actions.hidden = false; render();
        });
        const actions = chainElement('div'); actions.hidden = true;
        const add = chainButton(t('room.chain.addMember'), () => {addMember(drafts, targets); render();});
        actions.append(add, chainButton(t('room.chain.recheck'), () => {
            if (!field.reportValidity()) return;
            const stages = [...plan.stages];
            stages[index] = {...stages[index]!, members: drafts} satisfies RoomChainStageDraft;
            review({...plan, stages});
        }));
        field.append(chainElement('legend', `${t('room.chain.stage', {number: index + 1})} · ${stage.title}`), members, toggle, actions);
        render();
        return field;
    });
}

function showMember(member: RoomMember, target?: {name: string; model: string}): HTMLLIElement {
    const row = chainElement('li');
    row.append(chainElement('strong', member.displayName || member.alias),
        chainElement('span', ` · ${roleLabel(member)} · ${target?.name ?? ''} · ${target?.model ?? member.modelId ?? ''}`));
    if (member.instructions) row.append(chainElement('p', member.instructions));
    return row;
}
const roleLabel = ({role}: RoomMember) => t(role === 'moderator' ? 'room.chain.moderator' : 'room.chain.participant');
export function addMember(members: RoomMember[], targets: RoomTarget[]): void {
    const target = targets.find(row => row.kind === 'connection');
    if (!target || members.length >= 12) return;
    const aliases = new Set(members.map(row => row.alias));
    let number = members.length + 1;
    while (aliases.has('member-' + number)) number++;
    members.push({alias: 'member-' + number, instructions: '', target: {kind: target.kind, id: target.id}});
}
export function editMember(member: RoomMember, targets: RoomTarget[], remove: () => void): HTMLLIElement {
    const row = chainElement('li'), name = chainElement('input'), instructions = chainElement('textarea'), role = chainElement('select');
    name.value = member.displayName || member.alias; name.maxLength = 48; name.required = true;
    name.oninput = () => {member.displayName = name.value;};
    instructions.value = member.instructions; instructions.maxLength = 2048;
    instructions.oninput = () => {member.instructions = instructions.value;};
    role.append(new Option(t('room.chain.participant'), 'participant'), new Option(t('room.chain.moderator'), 'moderator'));
    role.value = member.role ?? 'participant';
    role.onchange = () => {member.role = role.value === 'moderator' ? 'moderator' : 'participant';};
    row.append(label(t('room.chain.members'), name), label(t('room.chain.moderator'), role),
        label(t('room.chain.model'), modelChoice(member, targets)), label(t('room.chain.assignment'), instructions),
        chainButton(t('room.chain.removeMember'), remove));
    return row;
}
function modelChoice(member: RoomMember, targets: RoomTarget[]): HTMLSelectElement {
    const select = chainElement('select');
    const pairs = targets.flatMap(target => (target.models ?? []).map(model => ({target, model})));
    pairs.forEach(({target, model}, index) => select.append(new Option(`${target.name} · ${model.label}`, String(index))));
    const selected = pairs.findIndex(({target, model}) => target.kind === member.target.kind && target.id === member.target.id
        && model.id === (member.modelId ?? target.defaultModelId));
    select.value = selected < 0 ? '' : String(selected);
    select.onchange = () => {
        const pair = pairs[Number(select.value)];
        if (pair) {member.target = {kind: pair.target.kind, id: pair.target.id}; member.modelId = pair.model.id; delete member.reasoningEffort;}
    };
    return select;
}
