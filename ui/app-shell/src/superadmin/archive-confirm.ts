import {escapeHTML, t} from '@nestos/common';
import type {PendingConfirmationRecord, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';

const archiveKinds = {
    'mail.archive': 'mail',
    'session.archive': 'session',
    'swarm.archive': 'swarm',
} as const;
type ArchiveRecord = PendingConfirmationRecord & {action: keyof typeof archiveKinds};

export function isArchive(record: PendingConfirmationRecord): record is ArchiveRecord {
    return Object.hasOwn(archiveKinds, record.action);
}

export function delegatedClient(record: PendingConfirmationRecord) {
    const name = (record.params.mcpDelegation as {clientId?: unknown} | undefined)?.clientId;
    return typeof name === 'string' && name.trim() ? name : undefined;
}

function completeTarget(item: SuperadminBatchItemRecord, kind: string, archived: boolean) {
    if (!item.target.id || !item.targetTitle?.trim()) return false;
    if (kind !== 'mail') return item.target.kind === kind;
    const preview = item.mailPreview;
    return item.target.kind === 'mail-message' && !!preview?.account && !!preview.messageId
        && (preview.source === 'local' || preview.source === 'gmail')
        && preview.action === (archived ? 'archive' : 'inbox');
}

export function completeArchive(record: ArchiveRecord): boolean {
    const {archived} = record.params;
    return !!delegatedClient(record) && typeof archived === 'boolean' && record.items.length > 0
        && record.items.every(item => completeTarget(item, archiveKinds[record.action], archived));
}

export function archiveHeading(record: ArchiveRecord) {
    const kind = archiveKinds[record.action], {archived} = record.params;
    const direction = archived ? 'archive' : 'restore';
    const summary = typeof archived === 'boolean' ? t(`superadmin.action.${kind}.${direction}`) : t('superadmin.confirm.archiveUnknown');
    const impact = completeArchive(record) ? t(`superadmin.confirm.${direction}.${kind}`) : t('superadmin.confirm.archiveIncomplete');
    return {summary, impact};
}

export function archiveTarget(item: SuperadminBatchItemRecord): string {
    const {target, mailPreview} = item;
    const row = (label: string, id: string) => `<span>${escapeHTML(label)} · <bdi>${escapeHTML(id)}</bdi></span>`;
    if (target.kind === 'session') return row(t('superadmin.confirm.sessionId'), target.id);
    if (target.kind === 'swarm') return row(t('superadmin.confirm.swarmId'), target.id);
    if (!mailPreview?.messageId) return '';
    const label = mailPreview.source === 'local' ? t('superadmin.confirm.localThread') : t('superadmin.confirm.gmailMessage');
    return row(label, mailPreview.messageId);
}
