import { t } from '../i18n';

export function harnessSessionDisplayTitle(session: {
    title: string;
    subagent?: {nickname: string | null; parentTitle?: string} | null;
}): string {
    if (!session.subagent) return session.title;
    const prefix = [t('harness.subagent'), session.subagent.nickname?.trim()].filter(Boolean).join(' ');
    return [prefix, session.subagent.parentTitle?.trim()].filter(Boolean).join(' · ');
}
