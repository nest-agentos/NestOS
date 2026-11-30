import {t} from '@nestos/common';
import type {RoomMember, RoomSettings, RoomTarget} from '@nestos/app-contracts/services';

export type RoomPresetId = 'review' | 'debate' | 'panel' | 'blank';

interface MemberBlueprint extends Omit<RoomMember, 'target'> {
    preferHarness?: boolean;
}

interface PresetBlueprint {
    id: RoomPresetId;
    labelKey: `room.preset.${RoomPresetId}`;
    settings: Omit<RoomSettings, 'members'>;
    members: MemberBlueprint[];
}

export const ROOM_PRESETS: readonly PresetBlueprint[] = [
    {
        id: 'review',
        labelKey: 'room.preset.review',
        settings: {
            title: '',
            rules: 'Focus on correctness, trade-offs, and concrete risks. Write final decisions to the shared blackboard.',
            speakingMode: 'moderator',
            conclusionPolicy: 'moderator-only',
            maxTurns: 8,
            tokenBudget: 48_000,
        },
        members: [
            {alias: 'lead', role: 'moderator', avatar: 'lead', tier: 'fast', maxOutputTokens: 512, instructions: 'Frame the question, invite perspectives, and synthesize the final decision.'},
            {alias: 'architect', avatar: 'architect', tier: 'optimal', maxOutputTokens: 1024, instructions: 'Propose clean architecture and implementation structure.'},
            {alias: 'critic', avatar: 'critic', tier: 'standard', maxOutputTokens: 1024, instructions: 'Challenge assumptions, find edge cases, and flag hidden costs.'},
        ],
    },
    {
        id: 'debate',
        labelKey: 'room.preset.debate',
        settings: {
            title: '',
            rules: 'Argue directly with evidence. Avoid repetition; each turn must add a new point or rebuttal.',
            speakingMode: 'moderator',
            conclusionPolicy: 'moderator-only',
            maxTurns: 8,
            tokenBudget: 32_000,
        },
        members: [
            {alias: 'judge', role: 'moderator', avatar: 'judge', tier: 'standard', maxOutputTokens: 1024, instructions: 'Alternate pro and con turns, enforce focus, and deliver a verdict.'},
            {alias: 'pro', avatar: 'spark', tier: 'standard', maxOutputTokens: 512, instructions: 'Defend the proposal with strongest benefits and mitigations.'},
            {alias: 'con', avatar: 'shield', tier: 'standard', maxOutputTokens: 512, instructions: 'Argue against the proposal with failure modes and alternatives.'},
        ],
    },
    {
        id: 'panel',
        labelKey: 'room.preset.panel',
        settings: {
            title: '',
            rules: 'Evaluate independently without seeing peers. The chair synthesizes agreements and divergences.',
            speakingMode: 'parallel',
            conclusionPolicy: 'moderator-only',
            maxTurns: 6,
            tokenBudget: 32_000,
        },
        members: [
            {alias: 'reviewer_a', avatar: 'lab', tier: 'standard', maxOutputTokens: 512, instructions: 'Review for simplicity, maintainability, and user experience.'},
            {alias: 'reviewer_b', avatar: 'shield', tier: 'standard', maxOutputTokens: 512, instructions: 'Review for reliability, security, and performance.'},
            {alias: 'chair', role: 'moderator', avatar: 'lead', tier: 'optimal', maxOutputTokens: 1024, instructions: 'Combine independent reviews into a prioritized action list.'},
        ],
    },
    {
        id: 'blank',
        labelKey: 'room.preset.blank',
        settings: {
            title: '',
            rules: '',
            speakingMode: 'handoff',
            conclusionPolicy: 'any',
            maxTurns: 8,
            tokenBudget: 32_000,
        },
        members: [],
    },
];

function pickTarget(targets: RoomTarget[], index: number, preferHarness?: boolean): RoomMember['target'] {
    if (!targets.length) return {kind: 'connection', id: ''};
    const connections = targets.filter(item => item.kind === 'connection');
    const harnesses = targets.filter(item => item.kind === 'harness');
    const pool = preferHarness && harnesses.length ? harnesses : connections.length ? connections : targets;
    const chosen = pool[index % pool.length];
    return {kind: chosen.kind, id: chosen.id};
}

export function buildPresetSettings(id: RoomPresetId, targets: RoomTarget[], currentTitle = ''): RoomSettings {
    const preset = ROOM_PRESETS.find(item => item.id === id) ?? ROOM_PRESETS[ROOM_PRESETS.length - 1];
    const title = currentTitle.trim() || (id === 'blank' ? '' : t(preset.labelKey));
    return {
        ...preset.settings,
        title,
        members: preset.members.map((member, index) => {
            const {preferHarness, ...rest} = member;
            return {...rest, target: pickTarget(targets, index, preferHarness)};
        }),
    };
}
