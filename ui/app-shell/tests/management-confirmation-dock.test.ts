// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import type {PendingConfirmationRecord, SuperadminChangeEvent, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {mountManagementConfirmations, prepareDecisionDiscussion} from '../src/superadmin/workbench-panels';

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
        observe: listener => {notify = listener; return release;}}, 'session', vi.fn(), {initial: [main, older]});
    const card = host.querySelector('[data-request-id="latest"]')!;
    const button = card.querySelector('button')!;
    const history = host.querySelector('details details')!;
    history.open = true; button.focus();
    try {
        for (let revision = 0; revision < 10; revision++) notify({kind: 'confirmation', revision});
        await vi.waitFor(() => expect(history.querySelector('[data-request-id="earlier"]')?.getAttribute('data-status')).toBe('rejected'));
        expect(listConfirmations).toHaveBeenCalledExactlyOnceWith({sessionId: 'session', limit: 30});
        expect(host.querySelector('[data-request-id="latest"]')).toBe(card);
        expect(document.activeElement).toBe(button);
        expect(host.querySelector('details details')).toBe(history);
        expect(history.open).toBe(true);
    } finally {dock.close();}
    expect(release).toHaveBeenCalledOnce();
});

it('collapses the confirmation dock locally and keeps the pending count current', async () => {
    const main = record('latest'), next = record('new');
    const confirmAction = vi.fn(), listConfirmations = vi.fn(async () => [next, main]);
    const port = {confirmAction, listConfirmations} as unknown as SuperadminPort;
    let notify!: (event: SuperadminChangeEvent) => void;
    const host = document.body.appendChild(document.createElement('div'));
    const view = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true,
        observe: listener => {notify = listener; return () => {}; }}, 'session', vi.fn(), {initial: [main]});
    const dock = host.querySelector<HTMLDetailsElement>('.superadmin__confirm-dock')!;
    const heading = dock.querySelector('summary')!, card = dock.querySelector('[data-request-id="latest"]');
    try {
        expect(dock.open).toBe(true);
        expect(heading.textContent).toBe('待确认 (1)');
        heading.click();
        expect(dock.open).toBe(false);
        expect(listConfirmations).not.toHaveBeenCalled();
        notify({kind: 'confirmation', revision: 1});
        await vi.waitFor(() => expect(heading.textContent).toBe('待确认 (2)'));
        expect(dock.open).toBe(false);
        heading.click();
        expect(dock.open).toBe(true);
        expect(dock.querySelector('[data-request-id="latest"]')).toBe(card);
        expect(confirmAction).not.toHaveBeenCalled();
    } finally {view.close();}
});

it('opens the saved decision contents in the originating confirmation dock before committing review', async () => {
    const board = {kind: 'kanban-board' as const, id: 'development', scope: 'user:admin'};
    const target = {kind: 'kanban-decision' as const, id: 'decision', parentId: board.id, scope: board.scope};
    const creation = {...record('created'), action: 'kanban.decision.create' as const, sessionId: 'session', status: 'confirmed' as const};
    const createdItem = {operationId: 'created', target: board, resultRef: target, expectedRevisions: {}, status: 'succeeded' as const};
    const receipt = {...creation, confirmedBy: 'admin', confirmedAt: 1, status: 'succeeded' as const, items: [createdItem]};
    const preview = {...record('review'), action: 'kanban.decision.review' as const, sessionId: 'session', params: {accept: true},
        items: [{operationId: 'review', target, expectedRevisions: {controlRevision: 2}, status: 'pending' as const,
            decisionReview: {title: 'Actual decision', content: '<script>literal</script>', rationale: 'Actual rationale', revision: 2, startAfterConfirmation: true as const}}]};
    const proposeAction = vi.fn(async () => preview), confirmAction = vi.fn();
    const port = {proposeAction, confirmAction, onChange: () => () => {}} as unknown as SuperadminPort;
    const host = document.body.appendChild(document.createElement('div'));
    const view = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true}, 'session', vi.fn(),
        {initial: [{...creation, items: [createdItem], receipt}]});
    try {
        host.querySelector<HTMLButtonElement>('[data-confirm-review="created"]')!.click();
        await vi.waitFor(() => expect(host.querySelector('[data-confirm-approve="review"]')).not.toBeNull());
        expect(proposeAction).toHaveBeenCalledExactlyOnceWith({action: 'kanban.decision.review', target, params: {accept: true}, sessionId: 'session'});
        const review = host.querySelector('[data-request-id="review"]')!;
        expect(review.textContent).toContain('Actual decision');
        expect(review.textContent).toContain('<script>literal</script>');
        expect(review.textContent).toContain('Actual rationale');
        expect(review.textContent).toContain('通过后运行一次');
        expect(review.querySelector('[data-confirm-approve]')?.textContent).toBe('通过并运行');
        expect(review.querySelector('script')).toBeNull();
        expect(confirmAction).not.toHaveBeenCalled();
    } finally {view.close();}
});

it('prepares an editable follow-up for the bound decision while leaving the confirmation pending', () => {
    const main = {...record('decision-request'), action: 'kanban.decision.create' as const, sessionId: 'session'};
    const other = {...main, requestId: 'other', sessionId: 'other-session'};
    let text = '保留已写好的问题';
    const editor = {commands: {getInputConfig: () => ({text})}, setText: vi.fn((value: string) => {text = value;}), focus: vi.fn()};
    const confirmAction = vi.fn(), rejectAction = vi.fn(), proposeAction = vi.fn();
    const port = {confirmAction, rejectAction, proposeAction, onChange: () => () => {}} as unknown as SuperadminPort;
    const host = document.body.appendChild(document.createElement('div'));
    const dock = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true}, 'session', vi.fn(), {
        initial: [main, other, record('stop')], discuss: row => prepareDecisionDiscussion(editor, row.requestId),
    });
    try {
        const buttons = host.querySelectorAll<HTMLButtonElement>('[data-confirm-discuss]');
        expect(buttons).toHaveLength(1);
        buttons[0]!.click(); buttons[0]!.click();
        expect(text).toMatch(/^保留已写好的问题\n\n.*decision-request/);
        expect(editor.setText).toHaveBeenCalledOnce(); expect(editor.focus).toHaveBeenCalledTimes(2);
        expect(host.querySelector('[data-request-id="decision-request"]')?.getAttribute('data-status')).toBe('pending');
        expect(host.querySelector('[data-confirm-approve="decision-request"]')).not.toBeNull();
        expect(confirmAction).not.toHaveBeenCalled(); expect(rejectAction).not.toHaveBeenCalled(); expect(proposeAction).not.toHaveBeenCalled();
    } finally {dock.close();}
});

it('offers discussion for expired and conflicted decisions and reports an unavailable composer', () => {
    const main = {...record('expired'), action: 'kanban.decision.review' as const, sessionId: 'session', expiresAt: 0};
    const conflicted = {...main, requestId: 'conflicted', status: 'conflicted' as const};
    const options = {port: {onChange: () => () => {}} as unknown as SuperadminPort, canOperate: true, isAdmin: true};
    const host = document.body.appendChild(document.createElement('div'));
    const editor = {commands: {}, setText: vi.fn(), focus: vi.fn()};
    const dock = mountManagementConfirmations(host, options, 'session', vi.fn(), {
        initial: [main, conflicted], discuss: row => prepareDecisionDiscussion(editor, row.requestId),
    });
    try {
        expect(host.querySelectorAll('[data-confirm-discuss]')).toHaveLength(2);
        expect(host.querySelectorAll('[data-confirm-repreview]')).toHaveLength(2);
        expect(host.querySelector('[data-confirm-approve]')).toBeNull();
        host.querySelector<HTMLButtonElement>('[data-confirm-discuss="expired"]')!.click();
        expect(host.querySelector('[data-confirm-feedback="expired"]')?.textContent).toContain('无法准备讨论草稿');
        expect(editor.setText).not.toHaveBeenCalled();
    } finally {dock.close();}
});
