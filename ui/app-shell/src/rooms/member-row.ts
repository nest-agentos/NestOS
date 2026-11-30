import {ROOM_AVATARS, resolveRoomAvatar, t, type LocaleKey} from '@nestos/common';
import type {RoomMember, RoomMemberRole, RoomTarget, RoomTargetModel} from '@nestos/app-contracts/services';
import {button, element, field, input, option, textarea} from './controls';

export interface MemberRowHandle {
    element: HTMLElement;
    read(): RoomMember;
    setOrder(index: number, total: number, isFirst: boolean): void;
    setAliasError(message: string): void;
    focusAlias(): void;
}

export interface MemberRowCallbacks {
    onChange(): void;
    onMove(delta: -1 | 1): void;
    onDuplicate(): void;
    onRemove(): void;
    onSaveProfile?(): void;
}

export interface MemberRowOptions {
    compactTools?: boolean;
}

function targetValue(target: RoomMember['target']): string {
    return `${target.kind}:${target.id}`;
}

function buildTargetSelect(targets: RoomTarget[], member?: RoomMember): HTMLSelectElement {
    const select = element('select');
    select.required = true;
    if (!targets.length) select.append(option('', '—'));
    appendGroup(select, t('room.connection'), targets.filter(item => item.kind === 'connection'));
    appendGroup(select, t('room.harness'), targets.filter(item => item.kind === 'harness'));
    if (member && member.target.id) {
        const value = targetValue(member.target);
        if (!targets.some(item => targetValue(item) === value)) select.append(option(value, t('room.targetMissing')));
        select.value = value;
    } else if (targets.length) {
        select.value = targetValue(targets[0]);
    }
    return select;
}

function appendGroup(select: HTMLSelectElement, label: string, items: RoomTarget[]): void {
    if (!items.length) return;
    const group = element('optgroup');
    group.label = label;
    for (const item of items) group.append(option(targetValue(item), item.name));
    select.append(group);
}

function buildSelect<T extends string>(options: readonly [T, string][], current: T): HTMLSelectElement {
    const select = element('select');
    for (const [value, label] of options) select.append(option(value, label));
    select.value = current;
    return select;
}

function populateModels(select: HTMLSelectElement, target: RoomTarget | undefined, selectedId?: string): RoomTargetModel[] {
    const models = target?.models ?? [];
    const defaultModel = models.find(item => item.id === target?.defaultModelId);
    const defaultLabel = defaultModel ? `${t('room.defaultChoice')} (${defaultModel.label})` : t('room.defaultChoice');
    select.replaceChildren(option('', defaultLabel), ...models.map(item => option(item.id, item.label)));
    if (selectedId && !models.some(item => item.id === selectedId)) select.append(option(selectedId, selectedId));
    select.value = selectedId ?? '';
    return models;
}

function populateEfforts(
    select: HTMLSelectElement, models: RoomTargetModel[], target: RoomTarget | undefined, modelId: string, selectedEffort?: string,
): boolean {
    const activeModelId = modelId || target?.defaultModelId;
    const efforts = models.find(item => item.id === activeModelId)?.reasoningEfforts ?? [];
    const defaultEffort = !modelId ? target?.defaultReasoningEffort : undefined;
    const defaultOpt = efforts.find(item => item.id === defaultEffort);
    const defaultLabel = defaultOpt ? `${t('room.defaultChoice')} (${defaultOpt.label})` : t('room.defaultChoice');
    select.replaceChildren(option('', defaultLabel), ...efforts.map(item => option(item.id, item.label)));
    if (selectedEffort && !efforts.some(item => item.id === selectedEffort)) select.append(option(selectedEffort, selectedEffort));
    select.value = selectedEffort ?? '';
    return efforts.length > 0 || !!selectedEffort;
}

function avatarDefaultName(id: string): string {
    return t(`room.avatarName.${id}` as LocaleKey);
}

function createAvatarControl(initialId: string | undefined, fallbackIndex: number, onSelect: (id: string) => void) {
    let current = resolveRoomAvatar(initialId, fallbackIndex);
    const trigger = button(current.icon, () => {
        picker.hidden = !picker.hidden;
        trigger.setAttribute('aria-expanded', String(!picker.hidden));
    });
    trigger.className = 'room__avatar';
    trigger.title = t('room.avatar');
    trigger.setAttribute('aria-label', t('room.avatar'));
    trigger.setAttribute('aria-expanded', 'false');
    const picker = element('div');
    picker.className = 'room__avatar-picker';
    picker.hidden = true;
    const apply = () => {
        trigger.textContent = current.icon;
        trigger.style.setProperty('--room-avatar-color', current.color);
        for (const node of picker.querySelectorAll<HTMLButtonElement>('.room__avatar-choice')) {
            node.dataset.active = String(node.dataset.avatar === current.id);
        }
    };
    for (const item of ROOM_AVATARS) {
        const choice = button(item.icon, () => {
            current = item;
            picker.hidden = true;
            trigger.setAttribute('aria-expanded', 'false');
            apply();
            onSelect(item.id);
        });
        choice.className = 'room__avatar-choice';
        choice.dataset.avatar = item.id;
        choice.style.setProperty('--room-avatar-color', item.color);
        picker.append(choice);
    }
    apply();
    return {trigger, picker, value: () => current.id};
}

export function createMemberRow(
    targets: RoomTarget[], member: RoomMember | undefined, callbacks: MemberRowCallbacks, defaultIndex = 0, options?: MemberRowOptions,
): MemberRowHandle {
    const row = element('div');
    row.className = 'room__member';
    const initialAvatar = resolveRoomAvatar(member?.avatar, defaultIndex);
    let autoAlias = !member?.alias;
    const alias = input(member?.alias ?? avatarDefaultName(initialAvatar.id));
    alias.required = true;
    alias.maxLength = 24;
    const avatar = createAvatarControl(member?.avatar, defaultIndex, id => {
        if (!alias.value.trim() || autoAlias) {
            alias.value = avatarDefaultName(id);
            autoAlias = true;
        }
        callbacks.onChange();
    });
    const badge = element('span');
    badge.className = 'room__member-badge';
    const titleWrap = element('div');
    titleWrap.className = 'room__member-title';
    titleWrap.append(avatar.trigger, badge);
    const up = button(t('room.moveUp'), () => callbacks.onMove(-1));
    const down = button(t('room.moveDown'), () => callbacks.onMove(1));
    const dup = button(t('room.duplicateMember'), callbacks.onDuplicate);
    const remove = button(t('room.removeMember'), callbacks.onRemove);
    const tools = element('div');
    tools.className = 'room__member-tools';
    if (!options?.compactTools) {
        if (callbacks.onSaveProfile) tools.append(button(t('room.saveProfile'), callbacks.onSaveProfile));
        tools.append(up, down, dup, remove);
    }
    const head = element('div');
    head.className = 'room__member-head';
    head.append(titleWrap, tools);

    const aliasError = element('p');
    aliasError.className = 'room__error';

    const role = buildSelect<RoomMemberRole>([
        ['participant', t('room.role.participant')],
        ['moderator', t('room.role.moderator')],
    ], member?.role ?? 'participant');

    const target = buildTargetSelect(targets, member);
    const model = element('select');
    const effort = element('select');
    const verbosity = buildSelect([
        ['512', t('room.verbosity.512')],
        ['1024', t('room.verbosity.1024')],
        ['2048', t('room.verbosity.2048')],
    ], String(member?.maxOutputTokens ?? 2048));
    const instructions = textarea(member?.instructions ?? '');
    instructions.rows = 2;

    const modelField = field(t('room.model'), model);
    const effortField = field(t('room.reasoningEffort'), effort);
    const verbosityField = field(t('room.verbosity'), verbosity);
    const hint = element('p', t('room.nativeBudget'));
    hint.className = 'room__hint';

    let currentModels: RoomTargetModel[] = [];
    const selectedTarget = () => targets.find(item => targetValue(item) === target.value);

    const syncEfforts = (savedEffort?: string) => {
        const chosenTarget = selectedTarget();
        effortField.hidden = !populateEfforts(effort, currentModels, chosenTarget, model.value, savedEffort);
    };

    const syncTarget = (savedModel?: string, savedEffort?: string) => {
        const chosenTarget = selectedTarget();
        const isHarness = target.value.startsWith('harness:');
        hint.hidden = !isHarness;
        verbosityField.hidden = isHarness;
        currentModels = populateModels(model, chosenTarget, savedModel);
        modelField.hidden = !chosenTarget || (!currentModels.length && !savedModel);
        syncEfforts(savedEffort);
    };

    target.onchange = () => {syncTarget(); callbacks.onChange();};
    model.onchange = () => {syncEfforts(); callbacks.onChange();};
    effort.onchange = () => callbacks.onChange();
    alias.oninput = () => {autoAlias = !alias.value.trim(); callbacks.onChange();};
    role.onchange = () => callbacks.onChange();
    verbosity.onchange = () => callbacks.onChange();
    syncTarget(member?.modelId, member?.reasoningEffort);

    const identityRow = element('div');
    identityRow.className = 'room__member-grid';
    identityRow.append(field(t('room.alias'), alias), field(t('room.role'), role), verbosityField);
    const runtimeRow = element('div');
    runtimeRow.className = 'room__member-grid';
    runtimeRow.append(field(t('room.target'), target), modelField, effortField);
    row.append(head, avatar.picker, identityRow, aliasError, runtimeRow, field(t('room.prompt'), instructions), hint);

    return {
        element: row,
        read: () => {
            const isHarness = target.value.startsWith('harness:');
            const id = target.value.includes(':') ? target.value.slice(target.value.indexOf(':') + 1) : '';
            const maxOut = Number(verbosity.value);
            return {
                alias: alias.value.trim(),
                instructions: instructions.value,
                target: {kind: isHarness ? 'harness' : 'connection', id},
                avatar: avatar.value(),
                ...(role.value === 'moderator' ? {role: 'moderator' as const} : {}),
                ...(model.value ? {modelId: model.value} : {}),
                ...(effort.value ? {reasoningEffort: effort.value} : {}),
                ...(!isHarness && maxOut !== 2048 ? {maxOutputTokens: maxOut} : {}),
            };
        },
        setOrder: (index, total, isFirst) => {
            badge.textContent = isFirst ? `#${index + 1} · ${t('room.firstSpeaker')}` : `#${index + 1}`;
            up.disabled = index === 0;
            down.disabled = index === total - 1;
        },
        setAliasError: message => {aliasError.textContent = message;},
        focusAlias: () => alias.focus(),
    };
}
