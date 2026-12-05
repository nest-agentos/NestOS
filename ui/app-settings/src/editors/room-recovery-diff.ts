import {escapeHTML, t} from '@nestos/common';
import type {RoomRecoveryView, RoomSettings} from '@nestos/app-contracts/services';

type Comparison = NonNullable<Extract<RoomRecoveryView, {kind: 'settings'}>['comparison']>;

export function roomRecoveryDiff(comparison: Comparison): string {
    const {current, previous, targets} = comparison;
    const fields = [
        [t('room.title'), current.title, previous.title],
        [t('room.rules'), current.rules, previous.rules],
        [t('room.speakingMode'), mode(current), mode(previous)],
        [t('room.conclusionPolicy'), policy(current), policy(previous)],
        [t('room.maxTurns'), current.maxTurns, previous.maxTurns],
        [t('room.tokenBudget'), current.tokenBudget / 1000, previous.tokenBudget / 1000],
    ];
    const rows = fields.filter(([, before, after]) => before !== after).map(([label, before, after]) =>
        row(String(label), escapeHTML(String(before)), escapeHTML(String(after))));
    if (JSON.stringify(current.members) !== JSON.stringify(previous.members)) {
        rows.push(row(t('roomRecovery.members'), members(current, targets), members(previous, targets)));
    }
    if (!rows.length) return `<p>${escapeHTML(t('roomRecovery.same'))}</p>`;
    return `<table class="room-recovery__diff"><thead><tr><td></td><th scope="col">${escapeHTML(t('roomRecovery.current'))}</th>
        <th scope="col">${escapeHTML(t('roomRecovery.previous'))}</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function row(label: string, current: string, previous: string): string {
    return `<tr><th scope="row">${escapeHTML(label)}</th><td>${current}</td><td>${previous}</td></tr>`;
}

function members(settings: RoomSettings, targets: Comparison['targets']): string {
    return `<ol>${settings.members.map(member => {
        const target = targets.find(item => item.id === member.target.id && item.kind === member.target.kind);
        const name = member.displayName ? `${member.displayName} (@${member.alias})` : `@${member.alias}`;
        const details = [t(`room.role.${member.role ?? 'participant'}`), target?.name ?? t('roomRecovery.bindingUnavailable'),
            member.modelId ?? t(`room.tier.${member.tier ?? 'standard'}`), member.reasoningEffort, member.maxOutputTokens];
        return `<li><strong>${escapeHTML(name)}</strong><div>${escapeHTML(details.filter(Boolean).join(' · '))}</div>
            ${member.instructions ? `<div>${escapeHTML(member.instructions)}</div>` : ''}</li>`;
    }).join('')}</ol>`;
}

const mode = (settings: RoomSettings) => t(`room.speakingMode.${settings.speakingMode ?? 'handoff'}`);
const policy = (settings: RoomSettings) => t(`room.conclusionPolicy.${settings.conclusionPolicy ?? 'any'}`);
