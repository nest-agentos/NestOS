import {randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, DiscussionGroup, DiscussionGroupEntry, RoomChainConfirmation, RoomChainPlan, RoomChainSource, RoomChainStageDraft,
    RoomMember, RoomSettings, RoomTarget} from '@nestos/app-contracts/services';
import {defaultDiscussionGroups} from './catalog';

type Catalog = Required<Pick<ApplicationBackend, 'listRooms' | 'roomTargets'>> & Pick<ApplicationBackend, 'discussionGroups'>;
interface Choice {label: string; category: string; source: RoomChainSource; preset?: RoomSettings}
interface StageSelection {choice: number; checkpoint: boolean; query?: string; members?: RoomMember[]; editing?: boolean}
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

async function chainChoices(backend: Catalog, projectId: string, mode: FormMode) {
    const [rooms, targets, catalog] = await Promise.all([backend.listRooms(projectId), backend.roomTargets(projectId),
        backend.discussionGroups?.({kind: 'catalog', operationId: randomUUID()})]);
    const current = rooms.filter(room => room.archivedAt === undefined);
    const projectChoices: Choice[] = current.map(room => {
        const repeated = current.some(other => other.id !== room.id && other.title === room.title);
        const stamp = room.updatedAt && new Date(room.updatedAt).toLocaleString();
        return {label: repeated ? [room.title, stamp, room.id.slice(0, 8)].filter(Boolean).join(' · ') : room.title,
            category: t('room.chain.projectRooms'), source: {kind: 'room', id: room.id}};
    });
    return {choices: [...projectChoices, ...presetChoices(catalog?.kind === 'catalog' ? catalog.entries : [], targets, mode)], targets};
}

function presetChoices(entries: DiscussionGroupEntry[], targets: RoomTarget[], mode: FormMode): Choice[] {
    const defaultTarget = memberTarget(targets, mode === 'discussion');
    const category = t('room.chain.groups');
    const saved: Choice[] = entries.flatMap(({id, revision, group}) => group ? [{label: group.name, category,
        source: {kind: 'group', id, revision}, preset: bindPreset(group, defaultTarget)}] : []);
    const overridden = new Set(saved.map(choice => choice.source.id));
    if (!defaultTarget) return saved;
    const defaults: Choice[] = defaultDiscussionGroups().filter(({id}) => !overridden.has(id)).map(({id, group}) => {
        const preset = bindPreset(group, defaultTarget);
        return {label: group.name, category, source: {kind: 'template', id, settings: preset}, preset};
    });
    return [...saved, ...defaults];
}

function memberTarget(targets: RoomTarget[], allowHarness: boolean) {
    return targets.find(target => target.kind === 'connection' && target.isDefault) ?? targets.find(target => target.kind === 'connection')
        ?? (allowHarness ? targets.find(target => target.kind === 'harness' && target.defaultModelId) : undefined);
}

function bindPreset(group: DiscussionGroup, target?: RoomTarget): RoomSettings {
    return {...group.settings, title: group.name, members: group.roles.map(({maxOutputTokens: _limit, ...role}) => ({
        ...role, target: {kind: target?.kind ?? 'connection', id: target?.id ?? ''},
    }))};
}

export class RoomChainPlanForm {
    readonly element = chainElement('form');
    readonly policy={maxDepth:1,maxConcurrency:1,rootTokenBudget:131072,wallClockTimeoutMs:86400000,approvalTimeoutMs:3600000};
    private readonly title = chainElement('input');
    private readonly input = chainElement('textarea');
    private readonly rows = chainElement('div');
    private readonly selections: StageSelection[] = [];
    private readonly add = chainButton(t('room.chain.add'), () => {
        this.selections.push({choice: -1, checkpoint: false}); this.render();
    });
    private constructor(private readonly choices: Choice[], readonly targets: RoomTarget[],
        preview: (plan: RoomChainPlan, presetBudget?: number) => void,private readonly flexible:boolean,private readonly mode:FormMode) {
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
        this.element.onsubmit = event => {event.preventDefault(); this.submit(preview);};
        this.render();
    }
    static async open(backend: Catalog, projectId: string, preview: (plan: RoomChainPlan, presetBudget?: number) => void,flexible=false,mode:FormMode='sequence') {
        const {choices, targets} = await chainChoices(backend, projectId, mode);
        return new RoomChainPlanForm(choices, targets, preview,flexible,mode);
    }
    private submit(preview: (plan: RoomChainPlan, presetBudget?: number) => void) {
        if (this.selections.some(row => !this.choices[row.choice])) return;
        const title = this.title.value.trim();
        const stages = this.selections.map(({choice, checkpoint, members}): RoomChainStageDraft => ({
            source: this.choices[choice]!.source, checkpoint, ...(members ? {members: structuredClone(members)} : {}),
        }));
        preview({title, input: this.mode === 'discussion' ? title : this.input.value, stages},
            this.choices[this.selections[0]!.choice]?.preset?.tokenBudget);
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
    private stage(row: StageSelection, index: number): HTMLFieldSetElement {
        const field = chainElement('fieldset'), select = chainElement('select'), checkpoint = chainElement('input');
        const search = chainElement('input'), roster = chainElement('div');
        search.type = 'search'; search.value = row.query ?? '';
        select.required = true;
        const options = () => this.renderChoices(select, row.choice, search.value);
        options();
        search.oninput = () => {row.query = search.value; options();};
        const renderRoster = () => {
            roster.hidden = !row.members;
            roster.replaceChildren(...(row.members ? presetRoster(row, row.members, this.targets) : []));
        };
        select.onchange = () => {
            const choice = select.value ? Number(select.value) : -1;
            if (choice === row.choice) return;
            row.choice = choice;
            const preset = this.choices[row.choice]?.preset;
            row.members = preset && structuredClone(preset.members);
            row.editing = false;
            renderRoster();
        };
        renderRoster();
        checkpoint.type = 'checkbox'; checkpoint.checked = row.checkpoint;
        checkpoint.onchange = () => {row.checkpoint = checkpoint.checked;};
        if (this.mode!=='discussion') field.append(chainElement('legend', t('room.chain.stage', {number: index+(this.mode==='append'?2:1)})));
        field.append(label(t('room.chain.search'), search), label(t('room.chain.choose'), select), roster);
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

function presetRoster(row: StageSelection, members: RoomMember[], targets: RoomTarget[]): HTMLElement[] {
    const roster = chainElement('ul'), details = chainElement('details'), editor = chainElement('ul');
    roster.className = 'room-chain-roster';
    editor.className = 'room-chain-member-editor';
    roster.setAttribute('aria-label', t('room.chain.members'));
    const summary = () => roster.replaceChildren(...members.map(member => chainElement('li',
        [member.displayName || member.alias, member.role === 'moderator' && roleLabel(member)].filter(Boolean).join(' · '))));
    const add = chainButton(t('room.chain.addMember'), () => {addMember(members, targets); render();});
    const render = () => {
        editor.replaceChildren(...members.map((member, index) => editMember(member, targets,
            () => {members.splice(index, 1); render();}, members.length === 1)));
        add.disabled = members.length >= 12 || !memberTarget(targets, true);
        summary();
    };
    editor.addEventListener('input', summary);
    editor.addEventListener('change', summary);
    details.append(chainElement('summary', t('room.chain.editMembers')), editor, add);
    details.open = row.editing ?? false;
    details.ontoggle = () => {
        if (row.members !== members) return;
        row.editing = details.open;
        if (details.open && !editor.childElementCount) render();
    };
    if (details.open) render();
    else summary();
    return [roster, details];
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
    const target = memberTarget(targets, true);
    if (!target || members.length >= 12) return;
    const aliases = new Set(members.map(row => row.alias));
    let number = members.length + 1;
    while (aliases.has('member-' + number)) number++;
    members.push({alias: 'member-' + number, instructions: '', target: {kind: target.kind, id: target.id}});
}
export function editMember(member: RoomMember, targets: RoomTarget[], remove: () => void, keepMember = false): HTMLLIElement {
    const row = chainElement('li'), name = chainElement('input'), instructions = chainElement('textarea'), role = chainElement('select');
    name.value = member.displayName ?? ''; name.placeholder = member.alias; name.maxLength = 64;
    name.oninput = () => {member.displayName = name.value.trim() || undefined;};
    instructions.value = member.instructions; instructions.maxLength = 2048;
    instructions.oninput = () => {member.instructions = instructions.value;};
    role.append(new Option(t('room.chain.participant'), 'participant'), new Option(t('room.chain.moderator'), 'moderator'));
    role.value = member.role ?? 'participant';
    role.onchange = () => {member.role = role.value === 'moderator' ? 'moderator' : 'participant';};
    const removeButton = chainButton(t('room.chain.removeMember'), remove);
    removeButton.disabled = keepMember;
    row.append(label(t('room.displayName'), name), label(t('room.role'), role),
        label(t('room.chain.model'), modelChoice(member, targets)), label(t('room.chain.assignment'), instructions), removeButton);
    return row;
}
function modelChoice(member: RoomMember, targets: RoomTarget[]): HTMLSelectElement {
    const select = chainElement('select');
    const pairs = targets.flatMap(target => {
        const models = target.models?.length ? target.models : target.defaultModelId ? [{id: target.defaultModelId, label: target.defaultModelId}] : [];
        return models.map(model => ({target, model}));
    });
    pairs.forEach(({target, model}, index) => select.append(new Option(`${target.name} · ${model.label}`, String(index))));
    const selected = pairs.findIndex(({target, model}) => target.kind === member.target.kind && target.id === member.target.id
        && model.id === (member.modelId ?? target.tierModelIds?.[member.tier ?? 'standard'] ?? target.defaultModelId));
    select.value = selected < 0 ? '' : String(selected);
    select.onchange = () => {
        const pair = select.value ? pairs[Number(select.value)] : undefined;
        if (pair) {member.target = {kind: pair.target.kind, id: pair.target.id}; member.modelId = pair.model.id; delete member.reasoningEffort;}
    };
    return select;
}
