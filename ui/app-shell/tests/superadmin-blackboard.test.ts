// @vitest-environment jsdom
import {describe, expect, it, vi} from 'vitest';
import type {
    PendingConfirmationRecord,
    SessionBlackboardPort,
    SuperadminBlackboardSnapshot,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import {mountManagementConfirmations} from '../src/superadmin/workbench-panels';
import {mountManagementBlackboard} from '../src/superadmin/blackboard';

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

    it('opens a scrollable floating preview modal on record click and supports interactive Markdown documents in ordinary sessions', async () => {
        const host = document.createElement('div');
        document.body.append(host);
        const onInsertPrompt = vi.fn();
        const onSendPrompt = vi.fn();
        const snapshot: SuperadminBlackboardSnapshot = {
            sessionId: 'ordinary-1',
            branch: 'main',
            revision: 2,
            updatedAt: 1_700_000_000_000,
            datasets: [
                {
                    id: 'rec-1',
                    toolId: 'session_blackboard_publish',
                    kind: 'mail-message',
                    view: 'records',
                    title: 'Inbox',
                    complete: true,
                    createdAt: 1_700_000_000_001,
                    items: [
                        {id: 'm1', title: 'First Mail', subtitle: 'alice@test.com'},
                        {id: 'm2', title: 'Second Mail', subtitle: 'bob@test.com'},
                    ],
                },
                {
                    id: 'doc-1',
                    toolId: 'session_blackboard_publish',
                    kind: 'document',
                    view: 'document',
                    title: 'Action Plan',
                    markdown: '## Rollout\n- [ ] Verify backup\n- [ ] Switch traffic\n\n| Step | Owner |\n| --- | --- |\n| Deploy | Ops |',
                    complete: true,
                    createdAt: 1_700_000_000_000,
                    items: [],
                },
            ],
        };
        const previewItem = vi.fn(async ({itemId}: {itemId: string}) => ({
            title: itemId === 'm1' ? 'First Mail' : 'Second Mail',
            content: itemId === 'm1' ? 'Full scrollable body of first mail.' : 'Body of second mail.',
            format: 'text' as const,
        }));
        const removeDataset = vi.fn(async () => {});
        const sessionPort: SessionBlackboardPort = {
            read: vi.fn(async () => snapshot),
            previewItem,
            removeDataset,
            onChange: () => () => {},
        };

        const board = mountManagementBlackboard(host, {
            sessionPort,
            sessionId: 'ordinary-1',
            branch: 'main',
            canOperate: false,
            onInsertPrompt,
            onSendPrompt,
        });
        board.start();

        try {
            await vi.waitFor(() => expect(host.querySelectorAll('.superadmin__blackboard-item')).toHaveLength(2));

            // Click record row to open floating preview modal
            host.querySelector<HTMLElement>('[data-bb-preview="m1"]')!.click();
            await vi.waitFor(() => expect(document.querySelector('.superadmin__bb-preview-text')?.textContent).toContain('Full scrollable body of first mail.'));

            // Navigate to next item in modal
            document.querySelector<HTMLButtonElement>('[data-bb-preview-next]')!.click();
            await vi.waitFor(() => expect(document.querySelector('.superadmin__bb-preview-text')?.textContent).toContain('Body of second mail.'));

            // Close modal
            document.querySelector<HTMLButtonElement>('[data-bb-preview-close]')!.click();
            expect(document.querySelector('.superadmin__bb-preview-dialog')).toBeNull();

            // Switch to Markdown document tab
            host.querySelector<HTMLButtonElement>('[data-bb-tab="doc-1"]')!.click();
            expect(host.querySelector('.superadmin__bb-md-table')).toBeTruthy();

            // Check first Markdown task checkbox and run checked tasks
            const taskBox = host.querySelector<HTMLInputElement>('[data-bb-md-task="0"]')!;
            taskBox.checked = true;
            taskBox.dispatchEvent(new Event('change', {bubbles: true}));
            host.querySelector<HTMLButtonElement>('[data-bb-md-action="tasks-send"]')!.click();
            await vi.waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
            expect(onSendPrompt.mock.calls[0][0]).toContain('Verify backup');

            // Click section quick-ask button
            host.querySelector<HTMLButtonElement>('[data-bb-md-section="Rollout"]')!.click();
            await vi.waitFor(() => expect(onInsertPrompt).toHaveBeenCalledTimes(1));
            expect(onInsertPrompt.mock.calls[0][0]).toContain('Rollout');

            // Close and remove document tab
            host.querySelector<HTMLButtonElement>('[data-bb-remove-tab="doc-1"]')!.click();
            await vi.waitFor(() => expect(removeDataset).toHaveBeenCalledWith({
                sessionId: 'ordinary-1', branch: 'main', datasetId: 'doc-1',
            }));
            expect(host.querySelector('[data-bb-tab="doc-1"]')).toBeNull();
        } finally {
            board.close();
            host.remove();
        }
    });
});

it('requires approval in a single dialog and reconciles unreferenced rows by operation ID', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const snapshot = structuredClone(mailSnapshot);
    snapshot.datasets[0].items.forEach(item => delete item.ref);
    const record = confirmationRecord();
    const first = record.items[0];
    const second = {...first, operationId:'op-item-2', target:{...first.target,id:'b'.repeat(64)}};
    const proposal = {...record, items:[first,second]};
    const confirmAction = vi.fn(async () => ({status:'executing',items:proposal.items}));
    const port = {readBlackboard:async () => snapshot, proposeBlackboardAction:async () => proposal,
        confirmAction, onChange:() => () => {}} as unknown as SuperadminPort;
    const dock = mountManagementConfirmations(host,{port,canOperate:true,isAdmin:true},'sess-1',vi.fn(),{branch:'main',initial:[]});
    const dialog = host.querySelector('dialog')!;
    dialog.showModal = () => dialog.setAttribute('open','');
    dialog.close = () => dialog.removeAttribute('open');
    const click = (selector:string) => host.querySelector<HTMLButtonElement>(selector)!.click();
    try {
        await vi.waitFor(() => expect(host.querySelectorAll('[data-bb-select]')).toHaveLength(2));
        click('[data-bb-bulk="all"]');
        click('[data-bb-action="mail.delete"]');
        await vi.waitFor(() => expect(dialog.open).toBe(true));
        expect(host.querySelectorAll('[data-request-id]')).toHaveLength(1);
        click('dialog > button');
        expect(host.querySelector('.superadmin__confirm-dock-content [data-confirm-approve]')).toBeTruthy();
        expect(confirmAction).not.toHaveBeenCalled();
        click('[data-bb-action="mail.delete"]');
        await vi.waitFor(() => expect(dialog.open).toBe(true));
        click('dialog [data-confirm-approve]');
        click('dialog [data-confirm-approve]');
        await vi.waitFor(() => expect(dialog.querySelector('progress')).toBeTruthy());
        expect(confirmAction).toHaveBeenCalledTimes(1);
        expect(confirmAction).toHaveBeenCalledWith({requestId:'req-1',expectedDigest:'digest-1',expectedAuthorizationRevision:1,background:true});
        dock.upsert({...proposal,status:'confirmed',items:[{...second,status:'failed'},{...first,status:'succeeded'}]});
        expect(Array.from(host.querySelectorAll<HTMLInputElement>('[data-bb-select]'),el => el.checked)).toEqual([false,true]);
        expect(dialog.querySelector('progress')?.value).toBe(2);
    } finally {dock.close();host.remove();}
});

it('keeps deliverables discoverable without board tabs and sends the displayed review revision',async()=>{
    const {createBlackboardView}=await import('../src/superadmin/BlackboardView');
    const host=document.createElement('div'),editDataset=vi.fn(async()=>{}),readArtifact=vi.fn(async()=>'<script>1</script>');
    const sessionPort={editDataset,readArtifact,removeDataset:vi.fn()} as unknown as SessionBlackboardPort;
    document.body.append(host);
    const view=createBlackboardView(host,{sessionPort,sessionId:'s',branch:'main',canOperate:false});
    const frame:SuperadminBlackboardSnapshot={sessionId:'s',branch:'main',revision:5,boardRevision:4,updatedAt:1,datasets:[]};
    try {
        const doc={id:'plan',toolId:'session_blackboard_publish',title:'Goal',kind:'document',view:'document',review:'pending',
            markdown:'draft',createdAt:1,items:[],complete:true} as const;
        view.applySnapshot({...frame,datasets:[{...doc,items:[]}]});
        host.querySelector<HTMLButtonElement>('[data-review="locked"]')!.click();
        expect(editDataset).toHaveBeenCalledWith(expect.objectContaining({datasetId:'plan',review:'locked',revision:4,operationId:expect.any(String)}));
        view.applySnapshot({...frame,datasets:[{...doc,review:'locked',items:[]}]});
        expect(host.querySelector('[data-bb-remove-tab]')).toBeNull();
        expect(host.querySelector('[data-review="edit"]')).toBeNull();
        view.applySnapshot({...frame,artifacts:[{id:'version1',name:'audit.md',kind:'report',summary:'<script>1</script>',version:1,createdAt:1,bytes:5,sha256:'abc'}]});
        expect(host.querySelector('[data-artifact="version1"]')).toBeTruthy();
        expect(host.querySelector('script')).toBeNull();
        expect(readArtifact).not.toHaveBeenCalled();
    } finally {view.close();host.remove();}
});

it('allows ordinary blackboard proposals and requires a button click with the displayed digest',async()=>{
    const {createBlackboardView}=await import('../src/superadmin/BlackboardView');
    const host=document.body.appendChild(document.createElement('div')),respondHandoff=vi.fn(async()=>{});
    const sessionPort={proposeHandoff:vi.fn(),respondHandoff} as unknown as SessionBlackboardPort;
    const view=createBlackboardView(host,{sessionPort,sessionId:'s',branch:'main',canOperate:false});
    const state:SuperadminBlackboardSnapshot={sessionId:'s',branch:'main',revision:2,updatedAt:1,datasets:[{id:'tab',title:'Plan',
        toolId:'session_blackboard_publish',view:'document',kind:'document',items:[],markdown:'- [ ] Step',complete:true,createdAt:1}]};
    try{
        view.applySnapshot(state);
        expect(host.querySelector('[data-handoff="new"]')).toBeTruthy();
        view.applySnapshot({...state,handoff:{requestId:'request',digest:'pinned',origin:'agent',projectId:'proj',title:'Test',
            boardId:'b',boardTitle:'<script>hello</script>',actor:'me',expiresAt:Date.now()+10,boardRevision:4,content:'<script>no</script>',
            targetKind:'decision',acceptance:'done',source:{system:'nestos-session-blackboard',projectId:'proj',id:'s',branch:'main',
                snapshotId:'tab',selected:[],sha256:'h',revision:1}}});
        expect(host.querySelector('script')).toBeNull();
        expect(respondHandoff).not.toHaveBeenCalled();
        host.querySelector<HTMLButtonElement>('[data-handoff="confirm"]')!.click();
        expect(respondHandoff).toHaveBeenCalledWith({sessionId:'s',branch:'main',requestId:'request',digest:'pinned',action:'confirm'});
    }finally{view.close();host.remove();}
});
