// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import type {PendingConfirmationRecord, SuperadminChangeEvent, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {mountManagementConfirmations} from '../src/superadmin/workbench-panels';

afterEach(() => {document.body.replaceChildren();});

it('restores authorized batch progress from the existing feed, defers hidden updates and ignores other sessions',async()=>{
    const source={batchId:'sb-'+'b'.repeat(32),status:'running',updatedAt:Date.now(),total:50,completed:10,
        failed:0,unknown:0,cancelled:0,truncated:1,conflicts:0,
        groups:[{index:0,offset:0,count:10,state:'completed',childSessionId:'child-01',summary:'untrusted'}]};
    const readAnalysisProgress=vi.fn(async()=>source);
    let notify!:(event:SuperadminChangeEvent)=>void;
    const host=document.body.appendChild(document.createElement('div'));
    const port={readAnalysisProgress} as unknown as SuperadminPort;
    const dock=mountManagementConfirmations(host,{port,canOperate:true,isAdmin:false,observe:listen=>{
        notify=listen;return ()=>{};
    }},'one',vi.fn(),{initial:[],branch:'main'});
    try {
        await vi.waitFor(()=>expect(host.textContent).toContain('10/50'));
        expect(readAnalysisProgress).toHaveBeenCalledExactlyOnceWith('one','main');
        expect(host.textContent).not.toContain('untrusted');
        expect(host.querySelector('a')?.href).toContain('child-01');
        notify({kind:'analysis',resourceId:'other',revision:2});
        host.hidden=true;
        notify({kind:'analysis',resourceId:'one',revision:3});
        source.completed=50;source.status='completed';
        await new Promise(resolve=>setTimeout(resolve,260));
        expect(readAnalysisProgress).toHaveBeenCalledTimes(1);
        host.hidden=false;
        await vi.waitFor(()=>expect(host.textContent).toContain('50/50'));
        expect(readAnalysisProgress).toHaveBeenCalledTimes(2);
        window.dispatchEvent(new Event('offline'));
        expect(host.textContent).toContain('50/50');
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(()=>expect(readAnalysisProgress).toHaveBeenCalledTimes(3));
        notify({kind:'permissions',revision:4});
        expect(host.querySelector<HTMLDetailsElement>('.superadmin__analysis-progress')?.hidden).toBe(true);
    } finally {dock.close();}
    expect(host.childElementCount).toBe(0);
});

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

it('renews a filtered mail confirmation and asks for a scope on legacy cards', async () => {
    const old = {...record('old-mail'), action: 'mail.delete' as const, sessionId: 'session', expiresAt: 1};
    const filtered = {...old, requestId: 'filtered-mail', params: {matchField: 'subject', matchTerm: 'qwen4'}};
    const refreshed = {...filtered, expiresAt: Date.now() + 60_000};
    const repreviewMailDeletion = vi.fn(async () => refreshed), proposeBatchAction = vi.fn();
    const port = {repreviewMailDeletion, proposeBatchAction, onChange: () => () => {}} as unknown as SuperadminPort;
    const host = document.body.appendChild(document.createElement('div'));
    const view = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true}, 'session', vi.fn(), {initial: [old, filtered]});
    try {
        expect(host.querySelector('[data-request-id="old-mail"]')?.textContent).toContain('重新指定');
        expect(host.querySelector('[data-confirm-repreview="old-mail"]')).toBeNull();
        host.querySelector<HTMLButtonElement>('[data-confirm-repreview="filtered-mail"]')!.click();
        await vi.waitFor(() => expect(host.querySelector('[data-confirm-approve="filtered-mail"]')).not.toBeNull());
        expect(repreviewMailDeletion).toHaveBeenCalledExactlyOnceWith({requestId: 'filtered-mail', expectedDigest: filtered.digest});
        expect(proposeBatchAction).not.toHaveBeenCalled();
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

it('opens the bound decision Session when discussion is requested from a legacy review', async () => {
    const target = {kind: 'kanban-decision' as const, id: 'decision', parentId: 'development', scope: 'user:admin'};
    const main = {...record('review'), action: 'kanban.decision.review' as const, sessionId: 'session', expiresAt: 0,
        items: [{operationId: 'review', target, expectedRevisions: {}, status: 'pending' as const}]};
    const url = '#/workbench/x1/harness/codex/sessions/discussion', openUrl = vi.fn(), confirmAction = vi.fn();
    const inspectResource = vi.fn(async () => ({details: {decisionSessionUrl: url}}));
    const port = {inspectResource, confirmAction, onChange: () => () => {}} as unknown as SuperadminPort;
    const host = document.body.appendChild(document.createElement('div'));
    const dock = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true, openUrl}, 'session', vi.fn(), {initial: [main]});
    try {
        host.querySelector<HTMLButtonElement>('[data-confirm-discuss="review"]')!.click();
        await vi.waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith(url));
        expect(inspectResource).toHaveBeenCalledExactlyOnceWith(target);
        expect(confirmAction).not.toHaveBeenCalled();
    } finally {dock.close();}
});

it.each([true, false])('opens a successful handoff only when its originating session is active (%s)', async isActive => {
    const board = {kind: 'kanban-board' as const, id: 'development', scope: 'user:admin'};
    const item = {operationId: 'handoff', target: board, expectedRevisions: {}, status: 'pending' as const};
    const main = {...record('handoff'), action: 'kanban.decision.discuss' as const, sessionId: 'session', items: [item]};
    const url = '#/workbench/x1/harness/codex/sessions/discussion', openUrl = vi.fn(), openApprovedDecision = vi.fn(async () => {});
    const confirmAction = vi.fn(async () => ({...main, status: 'succeeded', items: [{...item, status: 'succeeded', targetSessionId: 'discussion', targetSessionUrl: url}]}));
    const port = {confirmAction, onChange: () => () => {}} as unknown as SuperadminPort;
    const host = document.body.appendChild(document.createElement('div'));
    const dock = mountManagementConfirmations(host, {port, canOperate: true, isAdmin: true, openUrl, openApprovedDecision}, 'session', vi.fn(), {initial: [main], isActive: () => isActive});
    try {
        expect(host.querySelector('[data-confirm-discuss]')).toBeNull();
        host.querySelector<HTMLButtonElement>('[data-confirm-approve="handoff"]')!.click();
        await vi.waitFor(() => expect(host.querySelector('[data-confirm-session]')?.getAttribute('href')).toBe(url));
        if (isActive) expect(openApprovedDecision).toHaveBeenCalledExactlyOnceWith(url);
        else expect(openApprovedDecision).not.toHaveBeenCalled();
        expect(openUrl).not.toHaveBeenCalled();
        host.querySelector<HTMLAnchorElement>('[data-confirm-session]')!.click();
        expect(openUrl).toHaveBeenCalledExactlyOnceWith(url);
    } finally {dock.close();}
});

it('renders a scoped proposal immediately, reports timing and keeps confirmation explicit',async()=>{
    const host=document.body.appendChild(document.createElement('div'));
    const listConfirmations=vi.fn(async()=>[]),confirmAction=vi.fn(),reportDelivery=vi.fn();
    const onChange=vi.fn(()=>()=>{}),port={listConfirmations,confirmAction,onChange} as unknown as SuperadminPort;
    const dock=mountManagementConfirmations(host,{port,canOperate:true,isAdmin:true,reportDelivery},'session',vi.fn(),{initial:[]});
    try {
        expect(onChange).toHaveBeenCalledWith(expect.any(Function),undefined,'session');
        const notify=vi.mocked(port.onChange).mock.calls[0][0],proposal={...record('one'),sessionId:'session'};
        notify({kind:'confirmation',resourceId:'one',operationId:'one',revision:1,publishedAt:Date.now(),proposal});
        expect(host.querySelector('[data-request-id="one"]')).toBeTruthy();
        await vi.waitFor(()=>expect(reportDelivery).toHaveBeenCalledWith(expect.objectContaining({operationId:'one',code:'CONFIRMATION_INLINE'})));
        expect(listConfirmations).not.toHaveBeenCalled();
        notify({kind:'confirmation',resourceId:'two',operationId:'two',revision:2,publishedAt:Date.now(),
            proposal:{...record('two'),sessionId:'other'}});
        expect(host.querySelector('[data-request-id="two"]')).toBeNull();
        await vi.waitFor(()=>expect(listConfirmations).toHaveBeenCalledOnce());
        expect(confirmAction).not.toHaveBeenCalled();
    } finally {dock.close();}
});
