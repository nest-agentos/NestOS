import { ENTITY_ICONS } from '../i18n/icons';

export function harnessSessionDisplayTitle(session: {
    title: string;
    subagent?: {nickname: string | null; parentTitle?: string} | null;
}): string {
    if (!session.subagent) return session.title;
    const { parentTitle, nickname } = session.subagent;
    const title = [parentTitle?.trim(), nickname?.trim()].filter(Boolean).join('· ');
    return ENTITY_ICONS.subagent + title;
}
