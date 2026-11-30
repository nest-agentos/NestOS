import {randomUUID, resolveRoomAvatar, t, type LocaleKey} from '@nestos/common';
import type {RoomMember, RoomTarget} from '@nestos/app-contracts/services';
import {button, element, option} from './controls';
import {createMemberRow, type MemberRowHandle} from './member-row';

export type ProfileGroup = 'eng' | 'pro' | 'custom';
type FilterGroup = 'all' | ProfileGroup;

export interface RoomMemberProfile {
    id: string;
    group?: ProfileGroup;
    member: RoomMember;
}

interface BuiltinProfileSeed {
    id: string;
    group: Exclude<ProfileGroup, 'custom'>;
    avatar: string;
    role?: 'moderator';
    maxOutputTokens: number;
    promptKey: LocaleKey;
}

const STORAGE_KEY = 'nestos.room.memberProfiles.v2';
const MAX_PROFILES = 60;
let memoryProfiles: RoomMemberProfile[] | undefined;

const BUILTIN_PROFILE_SEEDS: readonly BuiltinProfileSeed[] = [
    {id: 'builtin-lead', group: 'eng', avatar: 'lead', role: 'moderator', maxOutputTokens: 512, promptKey: 'room.profilePrompt.lead'},
    {id: 'builtin-architect', group: 'eng', avatar: 'architect', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.architect'},
    {id: 'builtin-critic', group: 'eng', avatar: 'critic', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.critic'},
    {id: 'builtin-product', group: 'eng', avatar: 'compass', maxOutputTokens: 512, promptKey: 'room.profilePrompt.compass'},
    {id: 'builtin-security', group: 'eng', avatar: 'shield', maxOutputTokens: 512, promptKey: 'room.profilePrompt.shield'},
    {id: 'builtin-engineer', group: 'eng', avatar: 'terminal', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.terminal'},
    {id: 'builtin-qa', group: 'eng', avatar: 'lab', maxOutputTokens: 512, promptKey: 'room.profilePrompt.lab'},
    {id: 'builtin-creative', group: 'eng', avatar: 'spark', maxOutputTokens: 512, promptKey: 'room.profilePrompt.spark'},
    {id: 'builtin-strategist', group: 'pro', avatar: 'strategist', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.strategist'},
    {id: 'builtin-analyst', group: 'pro', avatar: 'analyst', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.analyst'},
    {id: 'builtin-legal', group: 'pro', avatar: 'legal', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.legal'},
    {id: 'builtin-marketing', group: 'pro', avatar: 'marketing', maxOutputTokens: 512, promptKey: 'room.profilePrompt.marketing'},
    {id: 'builtin-growth', group: 'pro', avatar: 'growth', maxOutputTokens: 512, promptKey: 'room.profilePrompt.growth'},
    {id: 'builtin-researcher', group: 'pro', avatar: 'researcher', maxOutputTokens: 1024, promptKey: 'room.profilePrompt.researcher'},
    {id: 'builtin-designer', group: 'pro', avatar: 'designer', maxOutputTokens: 512, promptKey: 'room.profilePrompt.designer'},
    {id: 'builtin-editor', group: 'pro', avatar: 'editor', maxOutputTokens: 512, promptKey: 'room.profilePrompt.editor'},
    {id: 'builtin-finance', group: 'pro', avatar: 'finance', maxOutputTokens: 512, promptKey: 'room.profilePrompt.finance'},
    {id: 'builtin-coach', group: 'pro', avatar: 'coach', maxOutputTokens: 512, promptKey: 'room.profilePrompt.coach'},
];

function storage(): Storage | undefined {
    try {
        const candidate = typeof window !== 'undefined' ? window.localStorage : globalThis.localStorage;
        return candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function' ? candidate : undefined;
    } catch {
        return undefined;
    }
}

export function builtinMemberProfiles(targets: RoomTarget[]): RoomMemberProfile[] {
    const defaultTarget = targets.find(item => item.kind === 'connection') ?? targets[0];
    const target: RoomMember['target'] = defaultTarget
        ? {kind: defaultTarget.kind, id: defaultTarget.id}
        : {kind: 'connection', id: ''};
    return BUILTIN_PROFILE_SEEDS.map(seed => ({
        id: seed.id,
        group: seed.group,
        member: {
            alias: t(`room.avatarName.${seed.avatar}` as LocaleKey),
            avatar: seed.avatar,
            ...(seed.role ? {role: seed.role} : {}),
            maxOutputTokens: seed.maxOutputTokens,
            instructions: t(seed.promptKey),
            target,
        },
    }));
}

export function loadMemberProfiles(targets: RoomTarget[] = []): RoomMemberProfile[] {
    try {
        const store = storage();
        if (!store) return memoryProfiles ? [...memoryProfiles] : builtinMemberProfiles(targets);
        const raw = store.getItem(STORAGE_KEY);
        if (raw == null) return builtinMemberProfiles(targets);
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return builtinMemberProfiles(targets);
        return parsed.filter((item): item is RoomMemberProfile =>
            !!item && typeof item.id === 'string' && !!item.member && typeof item.member.alias === 'string'
            && !!item.member.target && typeof item.member.target.id === 'string');
    } catch {
        return memoryProfiles ? [...memoryProfiles] : builtinMemberProfiles(targets);
    }
}

export function saveMemberProfiles(profiles: RoomMemberProfile[]): void {
    const clipped = profiles.slice(0, MAX_PROFILES);
    memoryProfiles = clipped;
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify(clipped));
    } catch { /* Ignore storage quota / private mode errors. */ }
}

export function upsertMemberProfile(member: RoomMember, targets: RoomTarget[], editId?: string): RoomMemberProfile[] {
    const list = loadMemberProfiles(targets);
    const clean: RoomMember = {
        alias: member.alias.trim(),
        instructions: member.instructions,
        target: {kind: member.target.kind, id: member.target.id},
        ...(member.avatar ? {avatar: member.avatar} : {}),
        ...(member.role === 'moderator' ? {role: 'moderator'} : {}),
        ...(member.modelId ? {modelId: member.modelId} : {}),
        ...(member.reasoningEffort ? {reasoningEffort: member.reasoningEffort} : {}),
        ...(member.maxOutputTokens !== undefined ? {maxOutputTokens: member.maxOutputTokens} : {}),
    };
    const index = editId
        ? list.findIndex(item => item.id === editId)
        : list.findIndex(item => item.member.alias.toLowerCase() === clean.alias.toLowerCase());
    const next = [...list];
    if (index >= 0) next[index] = {id: next[index].id, group: next[index].group ?? 'custom', member: clean};
    else next.push({id: randomUUID(), group: 'custom', member: clean});
    saveMemberProfiles(next);
    return next;
}

export function deleteMemberProfile(id: string, targets: RoomTarget[]): RoomMemberProfile[] {
    const next = loadMemberProfiles(targets).filter(item => item.id !== id);
    saveMemberProfiles(next);
    return next;
}

export function resetMemberProfiles(targets: RoomTarget[]): RoomMemberProfile[] {
    const next = builtinMemberProfiles(targets);
    saveMemberProfiles(next);
    return next;
}

export interface ProfileLibraryHandle {
    element: HTMLElement;
    saveFromMember(member: RoomMember): void;
}

export function createProfileLibrary(
    targets: RoomTarget[],
    onPick: (member: RoomMember) => void,
): ProfileLibraryHandle {
    const root = element('div');
    root.className = 'room__profiles';
    const bar = element('div');
    bar.className = 'room__profiles-bar';
    const groupSelect = element('select');
    const chips = element('div');
    chips.className = 'room__profiles-chips';
    const panel = element('div');
    panel.className = 'room__profiles-panel';
    panel.hidden = true;

    let activeGroup: FilterGroup = 'all';
    let editingId: string | undefined;
    let editorHandle: MemberRowHandle | undefined;
    let profiles = loadMemberProfiles(targets);

    const groups: readonly FilterGroup[] = ['all', 'eng', 'pro', 'custom'];
    for (const group of groups) groupSelect.append(option(group, t(`room.profiles.group.${group}` as LocaleKey)));
    groupSelect.value = activeGroup;
    groupSelect.onchange = () => {
        activeGroup = groupSelect.value as FilterGroup;
        renderChips();
    };

    const manageBtn = button(t('room.profiles.manage'), () => {
        panel.hidden = !panel.hidden;
        manageBtn.setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden) renderPanel();
    });
    manageBtn.className = 'room__pill';
    manageBtn.setAttribute('aria-expanded', 'false');
    bar.append(element('span', t('room.profiles.title')), groupSelect, manageBtn);
    root.append(bar, chips, panel);

    const resolveMemberForRoom = (member: RoomMember): RoomMember => {
        const hasTarget = targets.some(item => item.kind === member.target.kind && item.id === member.target.id);
        if (hasTarget || !targets.length) return {...member};
        const fallback = targets.find(item => item.kind === 'connection') ?? targets[0];
        return {...member, target: {kind: fallback.kind, id: fallback.id}, modelId: undefined, reasoningEffort: undefined};
    };

    const renderChips = () => {
        chips.replaceChildren();
        const visible = activeGroup === 'all'
            ? profiles
            : profiles.filter(item => (item.group ?? 'custom') === activeGroup);
        if (!visible.length) {
            const empty = element('span', t('room.profiles.empty'));
            empty.className = 'room__hint';
            chips.append(empty);
            return;
        }
        visible.forEach((profile, index) => {
            const avatar = resolveRoomAvatar(profile.member.avatar, index);
            const chip = button('', () => onPick(resolveMemberForRoom(profile.member)));
            chip.className = 'room__profile-chip';
            const icon = element('span', avatar.icon);
            icon.className = 'room__speaker-avatar';
            icon.style.setProperty('--room-avatar-color', avatar.color);
            const text = profile.member.modelId ? `${profile.member.alias} · ${profile.member.modelId}` : profile.member.alias;
            chip.append(icon, document.createTextNode(text));
            chips.append(chip);
        });
    };

    const openEditor = (profile?: RoomMemberProfile) => {
        editingId = profile?.id;
        renderPanel(true, profile?.member);
    };

    const renderPanel = (showEditor = false, draft?: RoomMember) => {
        panel.replaceChildren();
        const list = element('div');
        list.className = 'room__profiles-list';
        profiles.forEach((profile, index) => {
            const row = element('div');
            row.className = 'room__profiles-item';
            const avatar = resolveRoomAvatar(profile.member.avatar, index);
            const icon = element('span', avatar.icon);
            icon.className = 'room__speaker-avatar';
            icon.style.setProperty('--room-avatar-color', avatar.color);
            const meta = [profile.member.modelId, profile.member.reasoningEffort].filter(Boolean).join(' / ');
            const label = element('span', meta ? `${profile.member.alias} (${meta})` : profile.member.alias);
            const actions = element('div');
            actions.className = 'room__member-tools';
            actions.append(
                button(t('room.profiles.use'), () => onPick(resolveMemberForRoom(profile.member))),
                button(t('room.editArtifact'), () => openEditor(profile)),
                button(t('room.removeMember'), () => {
                    profiles = deleteMemberProfile(profile.id, targets);
                    renderChips();
                    renderPanel();
                }),
            );
            const left = element('div');
            left.className = 'room__member-title';
            left.append(icon, label);
            row.append(left, actions);
            list.append(row);
        });
        panel.append(list);

        if (showEditor) {
            editorHandle = createMemberRow(targets, draft, {
                onChange: () => {},
                onMove: () => {},
                onDuplicate: () => {},
                onRemove: () => renderPanel(false),
            }, profiles.length, {compactTools: true});
            const actions = element('div');
            actions.className = 'room__actions';
            actions.append(
                button(t('room.cancel'), () => renderPanel(false)),
                button(t('room.save'), () => {
                    const value = editorHandle!.read();
                    if (!value.alias || !value.target.id) return;
                    profiles = upsertMemberProfile(value, targets, editingId);
                    editingId = undefined;
                    renderChips();
                    renderPanel(false);
                }),
            );
            panel.append(editorHandle.element, actions);
            editorHandle.focusAlias();
        } else {
            const footer = element('div');
            footer.className = 'room__actions';
            const addBtn = button(t('room.profiles.new'), () => openEditor());
            addBtn.disabled = !targets.length;
            const resetBtn = button(t('room.profiles.reset'), () => {
                profiles = resetMemberProfiles(targets);
                renderChips();
                renderPanel();
            });
            footer.append(addBtn, resetBtn);
            panel.append(footer);
        }
    };

    renderChips();
    return {
        element: root,
        saveFromMember: member => {
            if (!member.alias.trim() || !member.target.id) return;
            profiles = upsertMemberProfile(member, targets);
            renderChips();
            if (!panel.hidden) renderPanel();
        },
    };
}
