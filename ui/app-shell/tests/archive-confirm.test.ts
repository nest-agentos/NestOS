// @vitest-environment jsdom
import {beforeEach, expect, it, vi} from 'vitest';
import {setLocale, t} from '@nestos/common';
import type {PendingConfirmationRecord, SuperadminBatchItemRecord, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {bindConfirmationCards, renderConfirmationCard} from '../src/superadmin/ConfirmationCard';

type Kind = 'mail' | 'session' | 'swarm';
const clientId = 'client<img src=x>', account = 'alice<script>@example.test';
beforeEach(async () => {await setLocale('zh-CN');});

function target(kind: Kind, archived: boolean, index: number): SuperadminBatchItemRecord {
    const source = index % 2 === 0 ? 'local' : 'gmail';
    return {operationId: 'item' + index, status: 'pending', targetTitle: 'Title <img src=x> ' + index,
        expectedRevisions: {authorizationRevision: 2}, target: {kind: kind === 'mail' ? 'mail-message' : kind,
            scope: 'user:alice', id: 'target-' + index, parentId: 'manager-session'},
        ...(kind === 'mail' ? {mailPreview: {source, account, action: archived ? 'archive' : 'inbox',
            messageId: source + '-id-<script>' + index, subject: 'Title ' + index}} : {})};
}

function proposal(kind: Kind, archived: boolean, count = 2): PendingConfirmationRecord {
    return {action: `${kind}.archive`, initiatorId: 'alice', operationId: 'op', requestId: 'request', sessionId: 'manager-session',
        status: 'pending', authorizationRevision: 2, digest: 'digest', isBatch: true, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
        params: {archived, mcpDelegation: {clientId, grantId: 'private-grant-id'}}, summary: '永久删除', impact: '移入回收站',
        items: Array.from({length: count}, (_, i) => target(kind, archived, i))};
}

function card(record: PendingConfirmationRecord) {
    const host = document.createElement('div');
    host.innerHTML = renderConfirmationCard(record, true);
    return host;
}

it.each(['mail', 'session', 'swarm'] as const)('shows both archive directions, client and every %s target as plain text', kind => {
    for (const archived of [true, false]) {
        const record = proposal(kind, archived, 50);
        const host = card(record);
        const direction = archived ? 'archive' : 'restore';
        expect(host.querySelector('.superadmin__confirm-title')!.textContent).toBe(t(`superadmin.action.${kind}.${direction}`));
        expect(host.querySelector('.superadmin__confirm-impact')!.textContent).toBe(t(`superadmin.confirm.${direction}.${kind}`));
        expect(host.textContent).not.toMatch(/删除|回收站|private-grant-id|mcpDelegation/);
        expect(host.querySelector('.superadmin__confirm-delegation')!.textContent).toContain(clientId);
        expect(host.querySelector('.superadmin__confirm-delegation')!.textContent).toContain(kind === 'mail' ? account : 'alice');
        expect(host.querySelector('img,script')).toBeNull();
        const rows = [...host.querySelectorAll('details li')];
        expect(rows).toHaveLength(50);
        expect(rows[49].textContent).toContain(record.items[49].targetTitle);
        expect(rows[49].textContent).toContain(kind === 'mail' ? 'gmail-id-<script>49' : 'target-49');
        if (kind === 'mail') expect(rows[0].textContent).toContain('local-id-<script>0');
        expect(host.querySelector('[data-confirm-approve]')).toBeTruthy();
        expect(host.querySelector('[data-confirm-reject]')).toBeTruthy();
        expect(card({...record, status: 'expired'}).querySelector('[data-confirm-approve],[data-confirm-repreview]')).toBeNull();
    }
});

it('keeps incomplete archive proposals rejectable but never offers approval', () => {
    const record = proposal('mail', true);
    const check = (item: PendingConfirmationRecord) => {
        const host = card(item);
        expect(host.querySelector('[data-confirm-approve]')).toBeNull();
        expect(host.querySelector('[data-confirm-reject]')).toBeTruthy();
        expect(host.textContent).toContain(t('superadmin.confirm.archiveIncomplete'));
    };
    check({...record, items: []});
    check({...record, params: {archived: true}});
    check({...record, params: {...record.params, archived: 'false'}});
    check({...record, items: [target('session', true, 0)]});
    check({...record, items: [target('mail', false, 0)]});
    delete record.items[1].mailPreview;
    check(record);
});

it('shows frozen targets to a reader without offering write actions', () => {
    const host = document.createElement('div');
    host.innerHTML = renderConfirmationCard(proposal('session', true), false);
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent).toContain(clientId);
    expect(host.textContent).toContain('target-0');
});

it.each(['mail', 'session', 'swarm'] as const)('confirms %s via its frozen digest and renders partial outcomes without replaying', async kind => {
    const record = proposal(kind, false);
    const items = record.items.map((item, i) => i ? {...item, status: 'failed', code: 'ARCHIVE_CONFLICT'} : {...item, status: 'succeeded'});
    const confirmAction = vi.fn(async () => ({items, status: 'partial'}));
    const host = card(record), next = vi.fn();
    const dispose = bindConfirmationCards(host, {superadmin: {confirmAction} as unknown as SuperadminPort, getRecord: () => record, onChanged: next});
    const approve = host.querySelector<HTMLButtonElement>('[data-confirm-approve]')!;
    approve.click();
    approve.click();
    await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
    expect(confirmAction).toHaveBeenCalledExactlyOnceWith({requestId: 'request', expectedDigest: 'digest', expectedAuthorizationRevision: 2});
    const updated = card(next.mock.calls[0][0]);
    expect(updated.textContent).toContain(t('superadmin.confirm.status.partial'));
    expect(updated.textContent).toContain('ARCHIVE_CONFLICT');
    expect(updated.querySelector('[data-confirm-approve]')).toBeNull();
    dispose();
});

it('rejects through the existing proposal request and renders the actual rejection', async () => {
    const record = proposal('swarm', true);
    const rejected = {...record, status: 'rejected'};
    const rejectAction = vi.fn(async () => rejected), next = vi.fn();
    const host = card(record);
    const dispose = bindConfirmationCards(host, {superadmin: {rejectAction} as unknown as SuperadminPort, getRecord: () => record, onChanged: next});
    host.querySelector<HTMLButtonElement>('[data-confirm-reject]')!.click();
    await vi.waitFor(() => expect(next).toHaveBeenCalledExactlyOnceWith(rejected));
    expect(rejectAction).toHaveBeenCalledExactlyOnceWith(record.requestId);
    expect(card(next.mock.calls[0][0]).textContent).toContain(t('superadmin.confirm.status.rejected'));
    dispose();
});
