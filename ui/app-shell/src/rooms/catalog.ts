import {ROOM_MAX_OUTPUT_TOKENS} from '@nestos/app-contracts';
import {t} from '@nestos/common';
import type {RoomRoleDefinition, RoomRoleProfile, RoomTemplate} from '@nestos/llm-ui/rooms';
import type {DiscussionGroup, DiscussionGroupEntry} from '@nestos/app-contracts/services';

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

type PresetId = 'news-event' | 'cyber-incident' | 'life-decision' | 'public-issue'
    | 'article-breakdown' | 'event-commentary' | 'style-imitation' | 'literary-creation'
    | 'review' | 'code-security' | 'incident-postmortem'
    | 'product-review' | 'deep-research' | 'brainstorm'
    | 'debate' | 'panel' | 'information-analysis' | 'blank';
type PresetGroup = 'life' | 'writing' | 'eng' | 'product' | 'reasoning' | 'custom';

function template(id: PresetId, group: PresetGroup, speakingMode: RoomTemplate['settings']['speakingMode'],
    maxTurns: number, tokenBudget: number, roles: readonly RoomRoleDefinition[]): RoomTemplate {
    return {id, group: t(`room.presetGroup.${group}`), name: t(`room.preset.${id}`), description: t(`room.preset.${id}.desc`), roles, settings: {
        rules: id === 'blank' ? '' : t(`room.preset.${id}.rules`), maxTurns, tokenBudget, speakingMode,
        conclusionPolicy: id === 'blank' ? 'any' : 'moderator-only',
    }};
}

type Perspective = 'pro' | 'con' | 'process' | 'impact' | 'evidence' | 'policy' | 'distribution'
    | 'factcheck' | 'motive' | 'trend' | 'threat' | 'mitigation' | 'cost' | 'pitfall' | 'wellbeing'
    | 'structure' | 'rhetoric' | 'reader' | 'angle' | 'voice' | 'stylecheck' | 'plot' | 'character' | 'cause' | 'sage';
function perspective(alias: Perspective, avatar: Avatar, tier: Tier = alias === 'impact' ? 'standard' : 'optimal'): RoomRoleDefinition {
    return {alias, displayName: t(`room.perspective.name.${alias}`), avatar, tier,
        maxOutputTokens: ROOM_MAX_OUTPUT_TOKENS,
        instructions: t(`room.perspective.${alias}`)};
}

function informationRole(role: 'cause' | 'sage', avatar: Avatar): RoomRoleDefinition {
    return {...perspective(role, avatar), alias: t(`room.perspective.alias.${role}`)};
}

export function roomTemplates(profiles: readonly RoomRoleProfile[]): RoomTemplate[] {
    const role = (id: string) => profiles.find(item => item.member.alias === id)!.member;
    const moderator = role('lead');
    const synthesis = {...moderator, instructions: t('room.perspective.synthesis')};
    return [
        // Current events & life
        template('news-event', 'life', 'parallel', 4, 64_000, [
            perspective('factcheck', 'researcher', 'standard'), perspective('motive', 'strategist', 'standard'),
            perspective('trend', 'analyst', 'standard'), {...synthesis, tier: 'standard'},
        ]),
        template('information-analysis', 'life', 'parallel', 4, 64_000, [
            perspective('factcheck', 'researcher', 'standard'), informationRole('cause', 'critic'), informationRole('sage', 'compass'), synthesis,
        ]),
        template('cyber-incident', 'life', 'moderator', 8, 64_000, [
            moderator, perspective('threat', 'shield'), perspective('mitigation', 'architect', 'standard'), role('legal'),
        ]),
        template('life-decision', 'life', 'moderator', 8, 48_000, [
            moderator, perspective('cost', 'finance', 'standard'), perspective('pitfall', 'critic'),
            perspective('wellbeing', 'coach', 'standard'),
        ]),
        template('public-issue', 'life', 'parallel', 4, 200_000, [
            perspective('evidence', 'researcher', 'standard'), perspective('policy', 'strategist', 'standard'),
            perspective('distribution', 'analyst', 'standard'), {...synthesis, tier: 'standard'},
        ]),
        // Writing & literature
        template('article-breakdown', 'writing', 'parallel', 4, 64_000, [
            perspective('structure', 'researcher', 'standard'), perspective('rhetoric', 'editor', 'standard'),
            perspective('reader', 'coach', 'standard'), {...synthesis, tier: 'standard'},
        ]),
        template('event-commentary', 'writing', 'moderator', 6, 48_000, [
            moderator, perspective('angle', 'researcher', 'standard'), perspective('voice', 'marketing', 'standard'), role('editor'),
        ]),
        template('style-imitation', 'writing', 'moderator', 8, 64_000, [
            moderator, perspective('rhetoric', 'editor', 'standard'), role('creative'), perspective('stylecheck', 'critic'),
        ]),
        template('literary-creation', 'writing', 'moderator', 8, 64_000, [
            moderator, perspective('plot', 'spark', 'standard'), perspective('character', 'coach', 'standard'), role('editor'),
        ]),
        // Engineering & tech
        template('review', 'eng', 'moderator', 8, 48_000, [moderator, role('architect'), role('critic')]),
        template('code-security', 'eng', 'moderator', 8, 64_000, [moderator, role('engineer'), role('security'), role('qa')]),
        template('incident-postmortem', 'eng', 'moderator', 8, 64_000, [moderator, role('architect'), role('engineer'), role('qa')]),
        // Product & content
        template('product-review', 'product', 'moderator', 8, 64_000, [moderator, role('product'), role('designer'), role('engineer'), role('user_research')]),
        template('deep-research', 'product', 'moderator', 8, 64_000, [moderator, role('researcher'), role('analyst'), role('editor')]),
        template('brainstorm', 'product', 'moderator', 8, 48_000, [moderator, role('creative'), role('product'), role('critic')]),
        // Debate & review
        template('debate', 'reasoning', 'moderator', 8, 32_000, [moderator, perspective('pro', 'spark'), perspective('con', 'critic')]),
        template('panel', 'reasoning', 'parallel', 4, 48_000, [perspective('process', 'lab'), perspective('impact', 'coach'), synthesis]),
        // Custom
        template('blank', 'custom', 'handoff', 8, 32_000, []),
    ];
}

export function defaultDiscussionGroups(): {id: string; group: DiscussionGroup}[] {
    return roomTemplates(roomRoles()).filter(template => template.id !== 'blank').map(template => ({id: template.id,
        group: {name: template.name, settings: template.settings,
            roles: template.roles.map(({target: _target, modelId: _model, reasoningEffort: _effort, ...role}) => role)}}));
}

export function mergeDiscussionTemplates(defaults: readonly RoomTemplate[], entries: DiscussionGroupEntry[]): RoomTemplate[] {
    const overrides = new Map(entries.map(({id, group}) => [id, group]));
    const templates = defaults.map(template => {
        const group = overrides.get(template.id);
        overrides.delete(template.id);
        return group ? {...template, ...templateFromGroup(template.id, group, template.group), description: undefined} : template;
    });
    const custom = [...overrides].flatMap(([id, group]) => group ? [templateFromGroup(id, group, t('room.presetGroup.custom'))] : []);
    return [...templates.filter(template => template.id !== 'blank'), ...custom, ...templates.filter(template => template.id === 'blank')];
}

function templateFromGroup(id: string, group: DiscussionGroup, category?: string): RoomTemplate {
    return {id, name: group.name, settings: group.settings, roles: group.roles, group: category};
}
