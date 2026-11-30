import {t} from '@nestos/common';
import type {
    RoomConclusionPolicy, RoomMember, RoomSettings, RoomSpeakingMode, RoomTarget,
} from '@nestos/app-contracts/services';
import {button, element, field, input, option, textarea} from './controls';
import {createProfileLibrary} from './member-profiles';
import {createMemberRow, type MemberRowHandle} from './member-row';
import {buildPresetSettings, ROOM_PRESETS, type RoomPresetId} from './presets';

export const newSettings = (): RoomSettings => ({
    title: '', rules: '', members: [], maxTurns: 8, tokenBudget: 32_000,
    speakingMode: 'handoff', conclusionPolicy: 'any',
});

type Save = (settings: RoomSettings) => Promise<void>;
const aliasPattern = /^[\p{L}\p{N}_-]{1,24}$/u;
const budgetPresetsK = [16, 32, 64, 200] as const;
const toBudgetK = (tokens: number): number => Math.min(1000, Math.max(2, Math.ceil(tokens / 1000)));

export function settingsForm(
    settings: RoomSettings, targets: RoomTarget[], save: Save, cancel?: () => void, isNew = false,
): HTMLFormElement {
    const form = element('form');
    form.className = 'room__form';
    const name = input(settings.title);
    name.required = true;
    name.maxLength = 160;
    const rules = textarea(settings.rules);
    rules.rows = 2;

    const speakingMode = selectOf<RoomSpeakingMode>([
        ['handoff', t('room.speakingMode.handoff')],
        ['moderator', t('room.speakingMode.moderator')],
        ['round-robin', t('room.speakingMode.round-robin')],
        ['parallel', t('room.speakingMode.parallel')],
    ], settings.speakingMode ?? 'handoff');
    const conclusionPolicy = selectOf<RoomConclusionPolicy>([
        ['any', t('room.conclusionPolicy.any')],
        ['moderator-only', t('room.conclusionPolicy.moderator-only')],
        ['turn-limit-only', t('room.conclusionPolicy.turn-limit-only')],
    ], settings.conclusionPolicy ?? 'any');
    const maxTurns = numberInput(settings.maxTurns, 1, 20);
    const budget = numberInput(toBudgetK(settings.tokenBudget), 2, 1000);
    const budgetBar = budgetPills(budget, () => validate());

    const membersField = element('fieldset');
    membersField.className = 'room__section';
    membersField.append(element('legend', t('room.members')));
    const harnessWarn = element('p', t('room.multiHarnessWarn'));
    harnessWarn.className = 'room__warn';
    harnessWarn.hidden = true;
    const memberList = element('div');
    const rows: MemberRowHandle[] = [];
    const add = button(t('room.addMember'), () => appendMember(undefined, true));
    const profileLibrary = createProfileLibrary(targets, member => {
        const existing = rows.map(item => item.read().alias);
        const taken = existing.some(item => item.toLowerCase() === member.alias.toLowerCase());
        const hasModerator = rows.some(item => item.read().role === 'moderator');
        appendMember({
            ...member,
            alias: taken ? nextAlias(member.alias, existing) : member.alias,
            ...(hasModerator && member.role === 'moderator' ? {role: 'participant'} : {}),
        });
    });
    membersField.append(profileLibrary.element, memberList, harnessWarn, add);

    const validation = element('p');
    validation.className = 'room__error';
    const submit = element('button', isNew ? t('room.new') : t('room.save'));
    submit.type = 'submit';
    const footer = element('div');
    footer.className = 'room__actions';
    if (cancel) footer.append(button(t('room.cancel'), cancel));
    footer.append(submit);

    const syncOrder = () => {
        const mode = speakingMode.value as RoomSpeakingMode;
        const firstIdx = resolveFirstSpeakerIndex(rows.map(r => r.read()), mode);
        rows.forEach((row, index) => row.setOrder(index, rows.length, index === firstIdx));
        add.disabled = !targets.length || rows.length >= 12;
    };

    const validate = () => {
        syncOrder();
        const members = rows.map(row => row.read());
        const harnessCount = members.filter(m => m.target.kind === 'harness' && m.target.id).length;
        harnessWarn.hidden = harnessCount < 2;
        const issue = validateMembers(rows, members, speakingMode.value as RoomSpeakingMode, conclusionPolicy.value as RoomConclusionPolicy);
        validation.textContent = issue;
        submit.disabled = !targets.length || !rows.length || !!issue;
        budgetBar.sync();
    };

    const appendMember = (member?: RoomMember, focus = false) => {
        if (rows.length >= 12) return;
        const row = createMemberRow(targets, member, {
            onChange: validate,
            onMove: delta => {
                const index = rows.indexOf(row);
                const next = index + delta;
                if (index < 0 || next < 0 || next >= rows.length) return;
                rows.splice(index, 1);
                rows.splice(next, 0, row);
                memberList.replaceChildren(...rows.map(item => item.element));
                validate();
            },
            onDuplicate: () => {
                const source = row.read();
                const alias = nextAlias(source.alias || 'agent', rows.map(item => item.read().alias));
                appendMember({...source, alias, role: 'participant', avatar: undefined}, true);
            },
            onRemove: () => {
                const index = rows.indexOf(row);
                if (index < 0) return;
                rows.splice(index, 1);
                row.element.remove();
                validate();
            },
            onSaveProfile: () => profileLibrary.saveFromMember(row.read()),
        }, rows.length);
        rows.push(row);
        memberList.append(row.element);
        validate();
        if (focus) row.focusAlias();
    };

    const applySettings = (next: RoomSettings) => {
        name.value = next.title;
        rules.value = next.rules;
        speakingMode.value = next.speakingMode ?? 'handoff';
        conclusionPolicy.value = next.conclusionPolicy ?? 'any';
        maxTurns.value = String(next.maxTurns);
        budget.value = String(toBudgetK(next.tokenBudget));
        rows.length = 0;
        memberList.replaceChildren();
        for (const member of next.members) appendMember(member);
        if (!rows.length && targets.length) appendMember();
        validate();
    };

    if (isNew) form.append(presetBar(id => applySettings(buildPresetSettings(id, targets, name.value))));
    const speakingField = speakingModeField(speakingMode);
    const protocol = section(t('room.section.protocol'), rowGrid(speakingField, field(t('room.conclusionPolicy'), conclusionPolicy)));
    const budgetField = field(t('room.tokenBudget'), budget);
    budgetField.append(budgetBar.element);
    const budgetSection = section(t('room.section.budget'), rowGrid(field(t('room.maxTurns'), maxTurns), budgetField));
    form.append(
        field(t('room.title'), name),
        ...(targets.length ? [] : [element('p', t('room.noTargets'))]),
        membersField,
        protocol,
        budgetSection,
        field(t('room.rules'), rules),
        validation,
        footer,
    );

    speakingMode.onchange = validate;
    conclusionPolicy.onchange = validate;
    budget.oninput = () => budgetBar.sync();
    applySettings(settings);

    form.onsubmit = event => {
        event.preventDefault();
        validate();
        if (submit.disabled) return;
        submit.disabled = true;
        const mode = speakingMode.value as RoomSpeakingMode;
        const policy = conclusionPolicy.value as RoomConclusionPolicy;
        void save({
            title: name.value.trim(),
            rules: rules.value,
            maxTurns: maxTurns.valueAsNumber,
            tokenBudget: Math.round(budget.valueAsNumber * 1000),
            members: rows.map(row => row.read()),
            ...(mode !== 'handoff' ? {speakingMode: mode} : {}),
            ...(policy !== 'any' ? {conclusionPolicy: policy} : {}),
        }).finally(() => {validate();});
    };
    return form;
}

function speakingModeField(select: HTMLSelectElement): HTMLElement {
    const wrap = element('div');
    wrap.className = 'room__field-wrap';
    const header = element('div');
    header.className = 'room__label-row';
    const help = element('div');
    help.className = 'room__help-box';
    help.hidden = true;
    const modes: readonly RoomSpeakingMode[] = ['handoff', 'moderator', 'round-robin', 'parallel'];
    for (const mode of modes) {
        const item = element('p');
        item.append(element('strong', `${t(`room.speakingMode.${mode}`)}：`), document.createTextNode(t(`room.speakingMode.${mode}.desc`)));
        help.append(item);
    }
    const toggle = button('?', () => {
        help.hidden = !help.hidden;
        toggle.setAttribute('aria-expanded', String(!help.hidden));
    });
    toggle.className = 'room__help-btn';
    toggle.title = t('room.speakingMode.help');
    toggle.setAttribute('aria-label', t('room.speakingMode.help'));
    toggle.setAttribute('aria-expanded', 'false');
    header.append(element('span', t('room.speakingMode')), toggle);
    wrap.append(header, select, help);
    return wrap;
}

function presetBar(onPick: (id: RoomPresetId) => void): HTMLElement {
    const wrap = element('div');
    wrap.className = 'room__presets';
    wrap.append(element('span', t('room.presets')));
    for (const preset of ROOM_PRESETS) {
        const btn = button(t(preset.labelKey), () => onPick(preset.id));
        btn.className = 'room__preset';
        wrap.append(btn);
    }
    return wrap;
}

function budgetPills(inputNode: HTMLInputElement, onChange: () => void): {element: HTMLElement; sync(): void} {
    const bar = element('div');
    bar.className = 'room__pills';
    const buttons = budgetPresetsK.map(value => {
        const btn = button(`${value}k`, () => {
            inputNode.value = String(value);
            onChange();
        });
        btn.className = 'room__pill';
        bar.append(btn);
        return {value, btn};
    });
    const sync = () => {
        const current = inputNode.valueAsNumber;
        for (const {value, btn} of buttons) btn.dataset.active = String(current === value);
    };
    return {element: bar, sync};
}

function validateMembers(
    rows: MemberRowHandle[], members: RoomMember[], mode: RoomSpeakingMode, policy: RoomConclusionPolicy,
): string {
    const counts = new Map<string, number>();
    for (const member of members) {
        const k = member.alias.toLowerCase();
        if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    let hasAliasError = false;
    rows.forEach((row, index) => {
        const alias = members[index].alias;
        let msg = '';
        if (alias && (!aliasPattern.test(alias) || alias.toLowerCase() === 'user')) msg = t('room.validation.aliasFormat');
        else if (alias && (counts.get(alias.toLowerCase()) ?? 0) > 1) msg = t('room.validation.aliasDuplicate');
        row.setAliasError(msg);
        if (msg) hasAliasError = true;
    });
    const moderators = members.filter(member => member.role === 'moderator').length;
    if (moderators > 1) return t('room.validation.moderatorUnique');
    if ((mode === 'moderator' || policy === 'moderator-only') && moderators !== 1) return t('room.validation.moderatorRequired');
    return hasAliasError ? t('room.error.ROOM_MEMBER_INVALID') : '';
}

function resolveFirstSpeakerIndex(members: RoomMember[], mode: RoomSpeakingMode): number {
    if (mode === 'moderator') {
        const mod = members.findIndex(member => member.role === 'moderator');
        if (mod >= 0) return mod;
    }
    if (mode === 'parallel') {
        const participant = members.findIndex(member => member.role !== 'moderator');
        if (participant >= 0) return participant;
    }
    return 0;
}

function nextAlias(base: string, existing: string[]): string {
    const clean = base.replace(/_\d+$/, '').slice(0, 20) || 'agent';
    const taken = new Set(existing.map(item => item.toLowerCase()));
    for (let i = 2; i < 99; i++) {
        const candidate = `${clean}_${i}`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return clean;
}

function section(title: string, ...children: HTMLElement[]): HTMLFieldSetElement {
    const fs = element('fieldset');
    fs.className = 'room__section';
    fs.append(element('legend', title), ...children);
    return fs;
}

function rowGrid(...children: HTMLElement[]): HTMLDivElement {
    const grid = element('div');
    grid.className = 'room__row';
    grid.append(...children);
    return grid;
}

function selectOf<T extends string>(options: readonly [T, string][], current: T): HTMLSelectElement {
    const select = element('select');
    for (const [value, label] of options) select.append(option(value, label));
    select.value = current;
    return select;
}

function numberInput(value: number, min: number, max: number): HTMLInputElement {
    const node = input(String(value), 'number');
    node.min = String(min);
    node.max = String(max);
    node.required = true;
    return node;
}
