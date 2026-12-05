import {t} from '@nestos/common';
import type {DiscussionGroup, DiscussionRole} from '@nestos/app-contracts/services';

export const emptyDiscussionGroup = (): DiscussionGroup => ({name: '', settings: {rules: '', maxTurns: 8, tokenBudget: 32_000},
    roles: [{alias: 'lead', instructions: '', role: 'moderator'}]});
const speaking = ['handoff', 'moderator', 'round-robin', 'parallel'] as const;
const conclusion = ['any', 'moderator-only', 'turn-limit-only'] as const;
const roomRoles = ['participant', 'moderator'] as const;
const tiers = ['standard', 'fast', 'optimal'] as const;

export function discussionGroupForm(group: DiscussionGroup, save: (group: DiscussionGroup) => void): HTMLFormElement {
    const form = document.createElement('form');
    const fields = groupFields(group);
    const roles = roleList(group.roles);
    const submit = action(t('action.save'));
    submit.type = 'submit';
    form.append(...fields.labels, roles.element, submit);
    form.addEventListener('submit', event => {event.preventDefault(); save({...fields.read(), roles: roles.read()});});
    return form;
}

function groupFields({name, settings}: DiscussionGroup) {
    const title = input(name, true, 160), rules = textarea(settings.rules);
    const mode = select(speaking, settings.speakingMode ?? 'handoff', name => t(`room.speakingMode.${name}`));
    const end = select(conclusion, settings.conclusionPolicy ?? 'any', name => t(`room.conclusionPolicy.${name}`));
    const turns = number(settings.maxTurns, 1, 20, 1), budget = number(settings.tokenBudget / 1000, 1.024, 1000, 0.001);
    return {labels: [field(t('discussionGroups.name'), title), field(t('room.rules'), rules), field(t('room.speakingMode'), mode),
        field(t('room.conclusionPolicy'), end), field(t('room.maxTurns'), turns), field(t('room.tokenBudget'), budget)],
        read: () => ({name: title.value, settings: {rules: rules.value, speakingMode: mode.value as typeof speaking[number],
            conclusionPolicy: end.value as typeof conclusion[number], maxTurns: turns.valueAsNumber, tokenBudget: Math.round(budget.valueAsNumber * 1000)}})};
}

function roleList(initial: DiscussionRole[]) {
    const element = document.createElement('fieldset'), legend = document.createElement('legend');
    const rows = document.createElement('div'), add = action(t('room.addMember'));
    const values = new Map<HTMLElement, () => DiscussionRole>();
    legend.textContent = t('discussionGroups.roles');
    const append = (role: DiscussionRole) => {
        const row = roleFields(role);
        const remove = action(t('room.removeMember'), () => {values.delete(row.element); row.element.remove(); add.disabled = false;});
        const moveUp = action(t('room.moveUp'), () => row.element.previousElementSibling?.before(row.element));
        const moveDown = action(t('room.moveDown'), () => row.element.nextElementSibling?.after(row.element));
        row.element.append(moveUp, moveDown, remove);
        rows.append(row.element);
        values.set(row.element, row.read);
        add.disabled = values.size >= 12;
    };
    add.onclick = () => append({alias: '', instructions: ''});
    for (const role of initial) append(role);
    element.append(legend, rows, add);
    return {element, read: () => Array.from(rows.children, row => values.get(row as HTMLElement)!())};
}

function roleFields(existing: DiscussionRole) {
    const element = document.createElement('fieldset');
    const alias = input(existing.alias, true, 24), name = input(existing.displayName ?? '', false, 160);
    const notes = textarea(existing.instructions);
    const role = select(roomRoles, existing.role ?? 'participant', name => t(`room.role.${name}`));
    const tier = select(tiers, existing.tier ?? 'standard', name => t(`room.tier.${name}`));
    element.append(field(t('room.alias'), alias), field(t('room.displayName'), name), field(t('room.role'), role),
        field(t('room.tier'), tier), field(t('discussionGroups.instructions'), notes));
    return {element, read: (): DiscussionRole => ({...existing, alias: alias.value.trim(), displayName: name.value.trim() || undefined,
        instructions: notes.value, role: role.value as DiscussionRole['role'], tier: tier.value as DiscussionRole['tier']})};
}

export function action(label: string, click?: () => void): HTMLButtonElement {
    const result = document.createElement('button');
    result.type = 'button'; result.className = 'settings-btn settings-btn--secondary';
    result.textContent = label;
    if (click) result.addEventListener('click', click);
    return result;
}

export function field(label: string, control: HTMLElement): HTMLLabelElement {
    const result = document.createElement('label');
    result.className = 'discussion-groups__field';
    result.append(label, control);
    return result;
}

function input(value: string, required: boolean, max: number): HTMLInputElement {
    const result = document.createElement('input');
    result.value = value; result.required = required; result.maxLength = max;
    return result;
}

function textarea(value: string): HTMLTextAreaElement {
    const result = document.createElement('textarea');
    result.value = value; result.rows = 2; result.maxLength = 2048;
    return result;
}

function number(value: number, min: number, max: number, step: number): HTMLInputElement {
    const result = input(String(value), true, 20);
    result.type = 'number'; result.min = String(min); result.max = String(max); result.step = String(step);
    return result;
}

function select<T extends string>(values: readonly T[], selected: T, label: (value: T) => string): HTMLSelectElement {
    const result = document.createElement('select');
    result.append(...values.map(value => new Option(label(value), value)));
    result.value = selected;
    return result;
}
