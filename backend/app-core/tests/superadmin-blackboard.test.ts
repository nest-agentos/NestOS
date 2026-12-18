import {deliveryTools,workspacePolicy} from '../src/session/deliveries';
import {describe, expect, it} from 'vitest';
import {KernelErrorCode, type Kernel} from '@nestos/durable-kernel';
import {
    pickCollectionHeaders,
    projectToolOutputToBlackboard,
    readBlackboardSnapshot,
    saveBlackboardDataset,
    selectBlackboardItems,
} from '../src/superadmin/blackboard';
import {
    createSessionBlackboardPort,
    createSessionBlackboardTools,
    SESSION_BLACKBOARD_TOOL_ID,
} from '../src/session/blackboard';
import type {ISessionRepository} from '@nestos/llm-session';

function fakeKernel() {
    const store = new Map<string, Map<string, unknown>>();
    const kernel = {
        async setShared(sessionId: string, key: string, value: unknown) {
            let map = store.get(sessionId);
            if (!map) {
                map = new Map();
                store.set(sessionId, map);
            }
            map.set(key, value);
        },
        async inspectSession(sessionId: string) {
            const map = store.get(sessionId);
            if (!map) {
                throw Object.assign(new Error('Not found'), {code: KernelErrorCode.SESSION_NOT_FOUND});
            }
            return {
                async getShared<T>(key: string) {
                    return map.has(key) ? {value: map.get(key) as T} : undefined;
                },
            };
        },
    } as unknown as Kernel;
    return {kernel, store};
}

describe('superadmin blackboard projection & persistence', () => {
    it('projects mail_search local and gmail collections with stable indices and actions', () => {
        const local = projectToolOutputToBlackboard('mail_search', {sender: 'billing@example.com'}, {
            collectionId: 'mc-0123456789abcdef0123456789abcdef',
            total: 2,
            selectionComplete: true,
            items: [
                {index: 0, subject: 'Invoice #1', from: 'billing@example.com', date: '2026-12-01T00:00:00Z', sourceId: 'inbox', url: '#/emails/t1'},
                {index: 1, subject: 'Invoice #2', from: 'billing@example.com', date: '2026-12-02T00:00:00Z', sourceId: 'inbox', url: '#/emails/t2'},
            ],
        });
        expect(local).toBeDefined();
        expect(local!.collectionOrigin).toBe('local');
        expect(local!.items).toHaveLength(2);
        expect(local!.items[0].availableActions).toEqual(['mail.delete']);
        expect(local!.items[1].collectionIndex).toBe(1);

        const gmail = projectToolOutputToBlackboard('mail_search', {connection: 'gmail-1', subject: 'Alert'}, {
            collectionId: 'mc-abcdef0123456789abcdef0123456789',
            total: 1,
            selectionComplete: true,
            items: [{index: 0, subject: 'Alert', from: 'ops@example.com'}],
        });
        expect(gmail!.collectionOrigin).toBe('gmail');
        expect(gmail!.items[0].availableActions).toEqual(['mail.google']);
    });

    it('projects superadmin_list_resources, notes, kanban activity, schedules, and runs', () => {
        const resources = projectToolOutputToBlackboard('superadmin_list_resources', {kind: 'session'}, {
            complete: true,
            totalCount: 1,
            items: [{
                ref: {kind: 'session', scope: 'local', id: 's-1'},
                title: 'API audit',
                status: 'running',
                availableActions: ['session.stop'],
                url: '#/workbench/local/session/s-1',
            }],
        });
        expect(resources!.kind).toBe('session');
        expect(resources!.items[0].ref?.id).toBe('s-1');
        expect(resources!.items[0].availableActions).toEqual(['session.stop']);

        const notes = projectToolOutputToBlackboard('superadmin_note_activity', {query: 'roadmap'}, {
            complete: true,
            total: 1,
            items: [{title: 'Q4 Roadmap', path: '/roadmap.md', change: 'updated', url: '#/notes/roadmap.md'}],
        });
        expect(notes!.kind).toBe('note');
        expect(notes!.items[0].title).toBe('Q4 Roadmap');

        const schedules = projectToolOutputToBlackboard('superadmin_list_schedules', {}, [
            {scheduleId: 'sch-1', title: 'Nightly DSH', status: 'active', nextRunAt: 1700000000000},
        ]);
        expect(schedules!.kind).toBe('schedule');
        expect(schedules!.items[0].availableActions).toContain('schedule.pause');

        const runs = projectToolOutputToBlackboard('superadmin_list_runs', {}, {
            complete: true,
            items: [{runId: 'run-1', stage: 'running', updatedAt: 1700000000000}],
        });
        expect(runs!.kind).toBe('run');
        expect(runs!.items[0].availableActions).toContain('run.cancel');
    });

    it('persists snapshots per owner+branch, bounds dataset history to 8, and handles missing sessions', async () => {
        const {kernel} = fakeKernel();
        expect(await readBlackboardSnapshot(kernel, 'missing', 'admin', 'main')).toBeUndefined();

        for (let i = 0; i < 10; i++) {
            await saveBlackboardDataset(kernel, 'sess-1', 'admin', 'main', {
                id: `ds-${i}`,
                toolId: 'superadmin_list_resources',
                kind: 'session',
                title: `Query ${i}`,
                complete: true,
                createdAt: 1000 + i,
                items: [{id: `item-${i}`, title: `Item ${i}`}],
            });
        }

        const mainSnap = await readBlackboardSnapshot(kernel, 'sess-1', 'admin', 'main');
        expect(mainSnap?.revision).toBe(10);
        expect(mainSnap?.datasets).toHaveLength(8);
        expect(mainSnap?.datasets[0].id).toBe('ds-9');
        expect(await readBlackboardSnapshot(kernel, 'sess-1', 'admin', 'other-branch')).toBeUndefined();
    });

    it('validates item selection and collection header picking strictly', () => {
        const snapshot = {
            sessionId: 'sess-1',
            branch: 'main',
            revision: 1,
            updatedAt: 1000,
            datasets: [{
                id: 'ds-1',
                toolId: 'mail_search',
                kind: 'mail-message' as const,
                title: 'Mail',
                collectionId: 'mc-0123456789abcdef0123456789abcdef',
                collectionOrigin: 'local' as const,
                complete: true,
                createdAt: 1000,
                items: [
                    {id: 'm1', title: 'One', collectionIndex: 0, availableActions: ['mail.delete' as const]},
                    {id: 'm2', title: 'Two', collectionIndex: 1, availableActions: ['mail.delete' as const]},
                ],
            }],
        };

        const selected = selectBlackboardItems(snapshot, 'ds-1', ['m2', 'm2'], 'mail.delete');
        expect(selected.items.map(i => i.id)).toEqual(['m2']);

        expect(() => selectBlackboardItems(snapshot, 'ds-1', [], 'mail.delete')).toThrow();
        expect(() => selectBlackboardItems(snapshot, 'ds-1', ['m1'], 'session.stop')).toThrow();
        expect(() => selectBlackboardItems(snapshot, 'ds-1', ['missing'], 'mail.delete')).toThrow();

        const picked = pickCollectionHeaders({
            collectionId: 'mc-0123456789abcdef0123456789abcdef',
            owner: 'admin',
            sessionId: 'sess-1',
            branch: 'main',
            createdAt: 1000,
            revision: 1,
            total: 2,
            warnings: [],
            membersDigest: 'x',
            items: [
                {id: 'h1', revision: 'r1', threadId: 't1', sourceId: 's1', subject: 'One', from: 'a@b.c', date: 1, url: '#/emails/t1'},
                {id: 'h2', revision: 'r2', threadId: 't2', sourceId: 's1', subject: 'Two', from: 'a@b.c', date: 2, url: '#/emails/t2'},
            ],
        }, selected.items);
        expect(picked.map(h => h.id)).toEqual(['h2']);
    });

    it('publishes Markdown documents and records across all sessions without overwriting existing tabs', async () => {
        const {kernel} = fakeKernel();
        const repository = {
            async getManifest(id: string) {
                return {id, currentBranch: 'main', folder: '/local'};
            },
        } as unknown as ISessionRepository;
        const [publishTool, listTool, removeTool] = createSessionBlackboardTools(() => kernel, () => repository);
        expect(publishTool.meta.id).toBe(SESSION_BLACKBOARD_TOOL_ID);
        expect(listTool.meta.id).toBe('session_blackboard_list');
        expect(removeTool.meta.id).toBe('session_blackboard_remove');
        const port = createSessionBlackboardPort({kernel, repository});
        const events: Array<{sessionId: string; revision: number}> = [];
        const off = port.onChange(event => events.push(event));

        try {
            const ctx = {sessionId: 'ordinary-1', taskId: 't1', effectId: 'e1', abortSignal: new AbortController().signal} as never;
            await publishTool.invoke({mode: 'document', id: 'plan-1', title: 'Release Plan', markdown: '## Steps\n- [ ] Check tests\n- [ ] Deploy'}, ctx);
            await publishTool.invoke({mode: 'records', title: 'Candidates', items: [{id: 'c1', title: 'Item A', content: 'Detailed body A'}]}, ctx);

            const listed = JSON.parse(await listTool.invoke({}, ctx));
            expect(listed.tabs).toHaveLength(2);

            const snap = await port.read('ordinary-1', 'main');
            expect(snap?.datasets).toHaveLength(2);
            expect(snap?.datasets.some(ds => ds.id === 'plan-1' && ds.view === 'document')).toBe(true);
            expect(events).toHaveLength(2);

            const recDs = snap!.datasets.find(ds => ds.view === 'records')!;
            const preview = await port.previewItem({sessionId: 'ordinary-1', branch: 'main', datasetId: recDs.id, itemId: 'c1'});
            expect(preview.content).toBe('Detailed body A');

            // Remove outdated tab via tool
            const removed = JSON.parse(await removeTool.invoke({id: 'plan-1'}, ctx));
            expect(removed.status).toBe('removed');
            const after = await port.read('ordinary-1', 'main');
            expect(after?.datasets).toHaveLength(1);
            expect(after?.datasets[0].id).toBe(recDs.id);
        } finally {
            off();
        }
    });
});

it('reads only the requested tab range or record and confines it to the active branch', async () => {
    const {kernel} = fakeKernel();
    let branch = 'main';
    const repo = {getManifest:async () => ({currentBranch:branch})} as unknown as ISessionRepository;
    const [publish,list,remove,read] = createSessionBlackboardTools(() => kernel, () => repo);
    const ctx = {sessionId:'a',taskId:'t',effectId:'e',abortSignal:new AbortController().signal} as never;
    expect([publish,remove].map(t => t.meta.sideEffect)).toEqual(['local','local']);
    expect(read.meta.sideEffect).toBe('none');
    const markdown = '😀内容"'.repeat(1500);
    await publish.invoke({id:'plan',title:'Plan',mode:'document',markdown},ctx);
    expect(await list.invoke({},ctx)).not.toContain('内容');
    const first = await read.invoke({id:'plan',limit:4096},ctx);
    expect(new TextEncoder().encode(first).length).toBeLessThanOrEqual(8192);
    const {text,nextOffset,revision} = JSON.parse(first);
    expect(text).toBe(Array.from(markdown).slice(0,nextOffset).join(''));
    const next = JSON.parse(await read.invoke({id:'plan',offset:nextOffset,limit:2,revision},ctx));
    expect(next.text).toBe(Array.from(markdown).slice(nextOffset,nextOffset+2).join(''));
    await publish.invoke({id:'table',title:'Results',mode:'records',items:[
        {id:'a',title:'Row',content:'chosen'}, {id:'b',title:'Other',content:'unselected'}]},ctx);
    await expect(read.invoke({id:'plan',revision},ctx)).rejects.toThrow('changed');
    const info = await read.invoke({id:'table',limit:1},ctx);
    expect(JSON.parse(info)).toMatchObject({items:[{id:'a'}],nextOffset:1});
    expect(info).not.toMatch(/chosen|unselected/);
    expect(JSON.parse(await read.invoke({id:'table',itemId:'a'},ctx)).text).toBe('chosen');
    branch = 'other';
    await expect(read.invoke({id:'table'},ctx)).rejects.toThrow('not found');
});

describe('human decisions and session deliverables',()=>{
    const sessionId='ordinary',branch='main';
    const repository={getManifest:async()=>({currentBranch:branch})} as unknown as ISessionRepository;
    const ctx=(effectId:string)=>({sessionId,taskId:'test',effectId,abortSignal:new AbortController().signal}) as never;
    it('protects confirmed constraints from edits, eviction, stale user updates and model removal',async()=>{
        const {kernel}=fakeKernel(),port=createSessionBlackboardPort({kernel,repository});
        const [write,,remove]=createSessionBlackboardTools(()=>kernel,()=>repository);
        const input={mode:'document',title:'Plan',id:'plan',review:'pending',markdown:'Draft'};
        await write.invoke(input,ctx('one'));
        const edit={sessionId,branch,revision:1,operationId:'confirm',datasetId:'plan',review:'locked' as const,markdown:'Final'};
        await port.editDataset!(edit);
        await port.editDataset!(edit);
        await expect(port.editDataset!({...edit,operationId:'other',review:'pending'})).rejects.toMatchObject({code:'ECONFLICT'});
        await expect(write.invoke(input,ctx('two'))).rejects.toThrow('BOARD_LOCKED');
        await expect(remove.invoke({id:'plan'},ctx('three'))).rejects.toThrow('BOARD_LOCKED');
        await expect(port.removeDataset!({sessionId,branch,datasetId:'plan'})).rejects.toThrow('BOARD_LOCKED');
        for(let i=0;i<13;i++)await write.invoke({...input,review:'proposed',id:'tab'+i},ctx('tab'+i));
        const saved=await port.read(sessionId,branch);
        expect(saved?.datasets).toHaveLength(12);
        expect(saved?.datasets.find(d=>d.id==='plan')).toMatchObject({review:'locked',markdown:'Final'});
        const policy=await workspacePolicy(kernel,repository,sessionId,['session_blackboard_list'],{});
        expect(policy.instructions).toContain('locked');
        expect(policy.instructions).not.toContain('Final');
        await port.editDataset!({...edit,operationId:'unlock',revision:saved!.revision,review:'proposed'});
        await write.invoke(input,ctx('unlocked'));
    });
    it('lists immutable versions without loading text, enforces the branch and pages Unicode safely',async()=>{
        const {kernel}=fakeKernel(),port=createSessionBlackboardPort({kernel,repository});
        const [publish,list,read]=deliveryTools(()=>kernel,repository);
        const input={name:'report.md',summary:'Results',kind:'report',content:'🪺'.repeat(3000)};
        const first=JSON.parse(await publish.invoke(input,ctx('first')));
        expect(JSON.parse(await publish.invoke(input,ctx('first')))).toEqual(first);
        await publish.invoke({...input,content:'Revision'},ctx('second'));
        const directory=JSON.parse(await list.invoke({},ctx('list')));
        expect(directory.items.map((a:{version:number})=>a.version)).toEqual([2,1]);
        expect(JSON.stringify(directory)).not.toContain('🪺');
        const chunk=JSON.parse(await read.invoke({id:first.id},ctx('read')));
        expect(chunk.text).toBe('🪺'.repeat(chunk.nextOffset));
        expect(await port.readArtifact!({sessionId,branch,id:first.id})).toBe(input.content);
        await expect(port.readArtifact!({sessionId,branch:'other',id:first.id})).rejects.toMatchObject({code:'EACCES'});
        expect((await port.read(sessionId,branch))?.artifacts).toHaveLength(2);
        const policy=await workspacePolicy(kernel,repository,sessionId,['artifact_list'],{});
        expect(policy.instructions).toContain('report.md');
        expect(policy.instructions).not.toContain('Revision');
        expect((await workspacePolicy(kernel,repository,sessionId,['Read'],{})).instructions).toBeUndefined();
    });
});
