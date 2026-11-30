import {t} from '@nestos/common';
import type {RoomMember, RoomSettings, RoomTarget} from '@nestos/app-contracts/services';
import {button, element, field, input, option, textarea} from './controls';

export const newSettings = (): RoomSettings => ({title: '', rules: '', members: [], maxTurns: 8, tokenBudget: 32_000});
type Save = (settings: RoomSettings) => Promise<void>;
type MemberRow = {element: HTMLElement; read(): RoomMember};

export function settingsForm(settings: RoomSettings, targets: RoomTarget[], save: Save, cancel: () => void): HTMLFormElement {
    const form = element('form'), name = input(settings.title), rules = textarea(settings.rules);
    form.className = 'room__form';
    name.required = true; name.maxLength = 160;
    const maxTurns = number(settings.maxTurns, 1, 20), budget = number(settings.tokenBudget, 1024, 1_000_000);
    const members = element('fieldset'), rows: MemberRow[] = [];
    members.append(element('legend', t('room.members')));
    const add = button(t('room.addMember'), () => append());
    const append = (member?: RoomMember) => {
        const row = memberRow(targets, member, () => {
            rows.splice(rows.indexOf(row), 1); row.element.remove(); add.disabled = !targets.length;
        });
        rows.push(row); members.insertBefore(row.element, add); add.disabled = !targets.length || rows.length >= 12;
    };
    members.append(add);
    for (const member of settings.members) append(member);
    if (!rows.length && targets.length) append();
    add.disabled = !targets.length || rows.length >= 12;
    const submit = element('button', t('room.save')); submit.disabled = !rows.length && !targets.length;
    const footer = element('div'); footer.className = 'room__actions'; footer.append(button(t('room.cancel'), cancel), submit);
    form.append(field(t('room.title'), name), field(t('room.rules'), rules), field(t('room.maxTurns'), maxTurns), field(t('room.tokenBudget'), budget),
        members, ...(targets.length ? [] : [element('p', t('room.noTargets'))]), footer);
    form.onsubmit = event => {
        event.preventDefault(); submit.disabled = true;
        void save({title: name.value.trim(), rules: rules.value, maxTurns: maxTurns.valueAsNumber, tokenBudget: budget.valueAsNumber,
            members: rows.map(row => row.read())}).finally(() => {submit.disabled = false;});
    };
    return form;
}

function number(value: number, min: number, max: number): HTMLInputElement {
    const node = input(String(value), 'number');
    node.min = String(min); node.max = String(max); node.required = true;
    return node;
}

function memberRow(targets: RoomTarget[], member: RoomMember | undefined, remove: () => void): MemberRow {
    const row = element('div'), alias = input(member?.alias), target = element('select'), instructions = textarea(member?.instructions);
    row.className = 'room__member';
    alias.required = true; alias.maxLength = 24;
    target.required = true;
    target.append(option('', '—'), ...targets.map(item => option(targetValue(item), `${item.name} · ${t(`room.${item.kind}`)}`)));
    if (member) {
        const value = targetValue(member.target);
        if (!targets.some(item => targetValue(item) === value)) target.append(option(value, t('room.targetMissing')));
        target.value = value;
    }
    const hint = element('p', t('room.nativeBudget'));
    const update = () => {hint.hidden = !target.value.startsWith('harness:');};
    target.onchange = update; update();
    row.append(field(t('room.alias'), alias), field(t('room.target'), target), field(t('room.prompt'), instructions),
        hint, button(t('room.removeMember'), remove));
    return {element: row, read: () => ({alias: alias.value.trim(), instructions: instructions.value,
        target: {kind: target.value.startsWith('harness:') ? 'harness' : 'connection', id: target.value.slice(target.value.indexOf(':') + 1)}})};
}

function targetValue(target: RoomMember['target']): string {
    return `${target.kind}:${target.id}`;
}
