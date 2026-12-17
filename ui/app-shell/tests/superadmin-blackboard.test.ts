// @vitest-environment jsdom
import {describe, expect, it, vi} from 'vitest';
import type {
    PendingConfirmationRecord,
    SuperadminBlackboardSnapshot,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import {mountManagementConfirmations} from '../src/superadmin/workbench-panels';

const mailSnapshot: SuperadminBlackboardSnapshot = {
    sessionId: 'sess-1',
    branch: 'main',
    revision: 1,
    updatedAt: 1_700_000_000_000,
    datasets: [
        {
            id: 'mc-0123456789abcdef0123456789abcdef',
            toolId: 'mail_search',
            kind: 'mail-message',
            title: 'Invoices',
            collectionId: 'mc-0123456789abcdef0123456789abcdef',
            collectionOrigin: 'local',
            totalCount: 2,
            complete: true,
            createdAt: 1_700_000_000_000,
            items: [
                {
                    id: 'mc-0123456789abcdef0123456789abcdef:0',
                    ref: {kind: 'mail-message', scope: 'user:admin', id: 'a'.repeat(64)},
                    title: 'Cloud Invoice Jan',
                    subtitle: 'billing@cloud.test',
                    source: 'inbox',
                    url: '#/emails/t1',
                    availableActions: ['mail.delete'],
                    collectionIndex: 0,
                },
                {
                    id: 'mc-0123456789abcdef0123456789abcdef:1',
                    ref: {kind: 'mail-message', scope: 'user:admin', id: 'b'.repeat(64)},
                    title: 'Team Newsletter',
                    subtitle: 'news@team.test',
                    source: 'inbox',
                    url: '#/emails/t2',
                    availableActions: ['mail.delete'],
                    collectionIndex: 1,
                },
            ],
        },
    ],
};

function confirmationRecord(status: PendingConfirmationRecord['status'] = 'pending'): PendingConfirmationRecord {
    return {
        requestId: 'req-1',
        operationId: 'op-1',
        action: 'mail.delete',
        initiatorId: 'admin',
        sessionId: 'sess-1',
        summary: 'Delete 1 mail',
        impact: 'Removes selected mail',
        digest: 'digest-1',
        authorizationRevision: 1,
        isBatch: true,
        items: [{
            operationId: 'op-item-1',
            target: {kind: 'mail-message', scope: 'user:admin', id: 'a'.repeat(64)},
            targetTitle: 'Cloud Invoice Jan',
            expectedRevisions: {},
            status: status === 'confirmed' ? 'succeeded' : 'pending',
        }],
        params: {},
        status,
        createdAt: 1_700_000_000_000,
        expiresAt: Date.now() + 60_000,
    };
}

describe('Superadmin collaborative blackboard UI', () => {
    it('loads datasets, filters, pins across tabs, proposes direct actions, and sends prompts', async () => {
        const host = document.createElement('div');
        document.body.append(host);
        const onInsertPrompt = vi.fn();
        const onSendPrompt = vi.fn();
        const onOpenUrl = vi.fn();
        const proposed = confirmationRecord('pending');
        const readBlackboard = vi.fn(async () => mailSnapshot);
        const proposeBlackboardAction = vi.fn(async () => proposed);
        const listConfirmations = vi.fn(async () => []);
        const port = {
            readBlackboard,
            proposeBlackboardAction,
            listConfirmations,
            onChange: () => () => {},
        } as unknown as SuperadminPort;

        const dock = mountManagementConfirmations(
            host,
            {port, canOperate: true, isAdmin: true, openUrl: onOpenUrl},
            'sess-1',
            vi.fn(),
            {branch: 'main', initial: [], onInsertPrompt, onSendPrompt},
        );

        try {
            await vi.waitFor(() => expect(host.querySelectorAll('.superadmin__blackboard-item')).toHaveLength(2));
            expect(host.classList.contains('superadmin__has-blackboard')).toBe(true);

            // Filter by keyword
            const filter = host.querySelector<HTMLInputElement>('[data-bb-filter]')!;
            filter.value = 'Invoice';
            filter.dispatchEvent(new Event('input', {bubbles: true}));
            expect(host.querySelectorAll('.superadmin__blackboard-item')).toHaveLength(1);

            // Select the matching item
            const checkbox = host.querySelector<HTMLInputElement>('[data-bb-select]')!;
            checkbox.checked = true;
            checkbox.dispatchEvent(new Event('change', {bubbles: true}));

            // Direct action button appears and triggers proposeBlackboardAction
            const deleteBtn = host.querySelector<HTMLButtonElement>('[data-bb-action="mail.delete"]')!;
            expect(deleteBtn).toBeTruthy();
            deleteBtn.click();
            await vi.waitFor(() => expect(proposeBlackboardAction).toHaveBeenCalledWith({
                sessionId: 'sess-1',
                branch: 'main',
                datasetId: mailSnapshot.datasets[0].id,
                action: 'mail.delete',
                itemIds: [mailSnapshot.datasets[0].items[0].id],
            }));
            // Confirmation dock renders the proposed card
            expect(host.querySelector('[data-request-id="req-1"]')).toBeTruthy();

            // Reference to chat & summarize prompt actions
            host.querySelector<HTMLButtonElement>('[data-bb-prompt="reference"]')!.click();
            await vi.waitFor(() => expect(onInsertPrompt).toHaveBeenCalledTimes(1));
            expect(onInsertPrompt.mock.calls[0][0]).toContain('collectionId=mc-0123456789abcdef0123456789abcdef index=0');

            host.querySelector<HTMLButtonElement>('[data-bb-prompt="summarize"]')!.click();
            await vi.waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));

            // Pin item and switch to pinned tab
            host.querySelector<HTMLButtonElement>('[data-bb-pin]')!.click();
            host.querySelector<HTMLButtonElement>('[data-bb-tab="__pinned__"]')!.click();
            expect(host.querySelectorAll('.superadmin__blackboard-item')).toHaveLength(1);

            // Sync confirmed execution outcome back to blackboard live status
            dock.upsert(confirmationRecord('confirmed'));
            const itemEl = host.querySelector<HTMLElement>('.superadmin__blackboard-item')!;
            expect(itemEl.dataset.opStatus).toBe('succeeded');

            // Collapse and expand toggle
            host.querySelector<HTMLButtonElement>('[data-bb-toggle]')!.click();
            expect(host.classList.contains('superadmin__blackboard-collapsed')).toBe(true);
        } finally {
            dock.close();
            host.remove();
        }
    });

    it('hides direct write actions for read-only viewers while keeping prompt reference actions', async () => {
        const host = document.createElement('div');
        document.body.append(host);
        const port = {
            readBlackboard: vi.fn(async () => mailSnapshot),
            proposeBlackboardAction: vi.fn(),
            listConfirmations: vi.fn(async () => []),
            onChange: () => () => {},
        } as unknown as SuperadminPort;

        const dock = mountManagementConfirmations(
            host,
            {port, canOperate: false, isAdmin: false},
            'sess-1',
            vi.fn(),
            {branch: 'main', initial: [], onInsertPrompt: vi.fn()},
        );

        try {
            await vi.waitFor(() => expect(host.querySelectorAll('.superadmin__blackboard-item')).toHaveLength(2));
            const checkbox = host.querySelector<HTMLInputElement>('[data-bb-select]')!;
            checkbox.checked = true;
            checkbox.dispatchEvent(new Event('change', {bubbles: true}));
            expect(host.querySelector('[data-bb-action="mail.delete"]')).toBeNull();
            expect(host.querySelector('[data-bb-prompt="reference"]')).toBeTruthy();
        } finally {
            dock.close();
            host.remove();
        }
    });
});
