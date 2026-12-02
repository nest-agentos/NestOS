import {ROOM_MAX_OUTPUT_TOKENS} from '@nestos/app-contracts';
import {t} from '@nestos/common';
import type {RoomRoleDefinition, RoomRoleProfile, RoomTemplate} from '@nestos/llm-ui/rooms';

type Group = 'general' | 'eng' | 'research' | 'pro';
type Tier = NonNullable<RoomRoleDefinition['tier']>;
type Avatar = 'lead' | 'architect' | 'critic' | 'compass' | 'shield' | 'terminal' | 'lab' | 'spark'
    | 'strategist' | 'analyst' | 'legal' | 'marketing' | 'growth' | 'researcher' | 'designer' | 'editor' | 'finance' | 'coach';

const roles: ReadonlyArray<readonly [id: string, group: Group, avatar: Avatar, tier: Tier]> = [
    ['lead', 'general', 'lead', 'optimal'],
    ['architect', 'eng', 'architect', 'optimal'],
    ['critic', 'general', 'critic', 'optimal'],
    ['product', 'eng', 'compass', 'standard'],
    ['security', 'eng', 'shield', 'optimal'],
    ['engineer', 'eng', 'terminal', 'standard'],
    ['qa', 'eng', 'lab', 'standard'],
    ['creative', 'general', 'spark', 'fast'],
    ['strategist', 'pro', 'strategist', 'optimal'],
    ['analyst', 'research', 'analyst', 'optimal'],
    ['legal', 'pro', 'legal', 'optimal'],
    ['marketing', 'pro', 'marketing', 'standard'],
    ['growth', 'pro', 'growth', 'standard'],
    ['researcher', 'research', 'researcher', 'optimal'],
    ['designer', 'eng', 'designer', 'standard'],
    ['editor', 'research', 'editor', 'fast'],
    ['finance', 'pro', 'finance', 'optimal'],
    ['user_research', 'research', 'coach', 'standard'],
];

export function roomRoleGroups() {
    return (['general', 'eng', 'research', 'pro'] as const).map(id => ({id, label: t(`room.profiles.group.${id}`)}));
}

export function roomRoles(): RoomRoleProfile[] {
    return roles.map(([alias, group, avatar, tier]) => {
        const displayName = t(`room.profileName.${avatar}`);
        return {id: 'builtin-' + (alias === 'user_research' ? 'coach' : alias), group,
            member: {alias, displayName, avatar, instructions: t(`room.profilePrompt.${avatar}`), tier, maxOutputTokens: ROOM_MAX_OUTPUT_TOKENS,
                ...(alias === 'lead' ? {role: 'moderator' as const} : {})}};
    });
}

/** Old libraries stored every stock role with the first connection already filled in. */
export function upgradeRoomRoles(value: unknown, defaults: readonly RoomRoleProfile[]): unknown {
    if (!Array.isArray(value)) return value;
    const stock = new Map(defaults.map(item => [item.id, item]));
    return value.map(item => {
        const preset = stock.get(item?.id), member = item?.member;
        const seed = roles.find(([, , avatar]) => avatar === preset?.member.avatar);
        if (!preset || !member || !seed || member.displayName !== undefined) return item;
        const [, , avatar] = seed;
        const group = preset.group;
        const oldOutput = ['architect', 'critic', 'terminal', 'strategist', 'analyst', 'legal', 'researcher'].includes(avatar) ? 1024 : 512;
        if (member.avatar === avatar && t(`room.avatarName.${avatar}`) === member.alias
            && t(`room.profilePrompt.${avatar}`) === member.instructions && member.role === preset.member.role
            && member.maxOutputTokens === oldOutput && !member.modelId && !member.reasoningEffort && !member.tier) return preset;
        return {...item, group};
    });
}

function template(id: 'review' | 'debate' | 'panel' | 'public-issue' | 'blank', speakingMode: RoomTemplate['settings']['speakingMode'],
    maxTurns: number, tokenBudget: number, roles: readonly RoomRoleDefinition[]): RoomTemplate {
    return {id, name: t(`room.preset.${id}`), description: t(`room.preset.${id}.desc`), roles, settings: {
        rules: id === 'blank' ? '' : t(`room.preset.${id}.rules`), maxTurns, tokenBudget, speakingMode,
        conclusionPolicy: id === 'blank' ? 'any' : 'moderator-only',
    }};
}

type Perspective = 'pro' | 'con' | 'process' | 'impact' | 'evidence' | 'policy' | 'distribution';
function perspective(alias: Perspective, avatar: Avatar, tier: Tier = alias === 'impact' ? 'standard' : 'optimal'): RoomRoleDefinition {
    return {alias, displayName: t(`room.perspective.name.${alias}`), avatar, tier,
        maxOutputTokens: ROOM_MAX_OUTPUT_TOKENS,
        instructions: t(`room.perspective.${alias}`)};
}

export function roomTemplates(profiles: readonly RoomRoleProfile[]): RoomTemplate[] {
    const role = (id: string) => profiles.find(item => item.member.alias === id)!.member;
    const moderator = role('lead');
    const synthesis = {...moderator, instructions: t('room.perspective.synthesis')};
    return [
        template('review', 'moderator', 8, 48_000, [moderator, role('architect'), role('critic')]),
        template('debate', 'moderator', 8, 32_000, [moderator, perspective('pro', 'spark'), perspective('con', 'critic')]),
        template('panel', 'parallel', 4, 48_000, [perspective('process', 'lab'), perspective('impact', 'coach'), synthesis]),
        template('public-issue', 'parallel', 4, 200_000, [
            perspective('evidence', 'researcher', 'standard'), perspective('policy', 'strategist', 'standard'),
            perspective('distribution', 'analyst', 'standard'), {...synthesis, tier: 'standard'},
        ]),
        template('blank', 'handoff', 8, 32_000, []),
    ];
}
