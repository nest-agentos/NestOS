// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import type {PendingConfirmationRecord, SuperadminChangeEvent, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {mountManagementConfirmations} from '../src/superadmin/workbench-panels';

afterEach(() => {document.body.replaceChildren();});

function record(requestId: string): PendingConfirmationRecord {
    return {requestId, operationId: requestId, action: 'session.stop', initiatorId: 'admin', summary: requestId,
        impact: 'Stops the session', digest: requestId, authorizationRevision: 1, isBatch: false,
        items: [], params: {}, status: 'pending', createdAt: 1, expiresAt: Date.now() + 60000};
}

it('coalesces confirmation invalidations and preserves unchanged cards and controls', async () => {
    const main = record('latest'), older = record('earlier'), release = vi.fn();
    const listConfirmations = vi.fn(async () => [structuredClone(main), {...older, status: 'rejected' as const}]);
    const port = {listConfirmations} as unknown as SuperadminPort;
    let notify!: (event: SuperadminChangeEvent) => void;
    const host = document.body.appendChild(document.createElement('div'));
    const dock = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true,
        observe: listener => {notify = listener; return release;}}, 'session', vi.fn(), [main, older]);
    const card = host.querySelector('[data-request-id="latest"]')!;
    const button = card.querySelector('button')!;
    const history = host.querySelector('details')!;
    history.open = true; button.focus();
    try {
        for (let revision = 0; revision < 10; revision++) notify({kind: 'confirmation', revision});
        await vi.waitFor(() => expect(history.querySelector('[data-request-id="earlier"]')?.getAttribute('data-status')).toBe('rejected'));
        expect(listConfirmations).toHaveBeenCalledExactlyOnceWith({sessionId: 'session', limit: 30});
        expect(host.querySelector('[data-request-id="latest"]')).toBe(card);
        expect(document.activeElement).toBe(button);
        expect(host.querySelector('details')).toBe(history);
        expect(history.open).toBe(true);
    } finally {dock.close();}
    expect(release).toHaveBeenCalledOnce();
});
