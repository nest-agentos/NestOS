import {expect,it,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {KanbanAutomationJournal,reviewCleanupKey,deliveryKey} from '@nestos/kanban/integration';
import {currentDelivery,deliveryProjection} from '../src/kanban/delivery-current';
import {managementScopeKey,managementScopesKey,integratedContributionKey} from '../src/presets/kanban-management-scope-catalog';

const source={itemId:'leaf',dispatchId:'attempt',title:'Source'};
const scope={id:'s',ownerId:'m',boardId:'b',stage:'accepted',contributors:[source]};
const groups=(id:string)=>new Map([['repo',[{...source,dispatchId:id}]]]);
const stamp=managementScopeKey(scope.id),cleanup=reviewCleanupKey('b','m','s');
async function fixture(){
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    const fs=await manager.openFileSystem('/'),legacy=new KanbanAutomationJournal(fs);
    await legacy.open();
    await legacy.update(stamp,()=>scope);
    await legacy.update(managementScopesKey('b','m'),()=>['s']);
    await legacy.update(integratedContributionKey('b','m','attempt'),()=>({scopeId:'s'}));
    await legacy.update(cleanup,()=>({state:'failed',code:'WORKTREE_DIRTY'}));
    const journal=new KanbanAutomationJournal(fs,{projection:deliveryProjection});
    await journal.open();
    return {journal,manager,read:()=>currentDelivery(journal,'b','m',groups('attempt'))};
}
it('reads migrated status by one key, isolates new attempts and rolls back with failed writes',async()=>{
    const {journal,manager,read}=await fixture();
    try{
        const calls=vi.spyOn(journal,'get');
        expect(await read()).toMatchObject({state:'blocked',stage:'cleanup',code:'WORKTREE_DIRTY'});
        expect(calls).toHaveBeenCalledOnce();
        expect(await currentDelivery(journal,'b','m',groups('next'))).toBeUndefined();
        await expect(journal.updateMany([{key:stamp,change:()=>({...scope,stage:'cleaned'})},
            {key:'broken',change:()=>{throw Error('aborted');}}])).rejects.toThrow('aborted');
        expect(await read()).toMatchObject({state:'blocked'});
        await journal.update(stamp,()=>({...scope,stage:'cleaned'}));
        expect(await read()).toMatchObject({state:'completed'});
        await journal.update(stamp,()=>({...scope,stage:'prepared'}));
        expect(await read()).toBeUndefined();
    }finally{await manager.dispose();}
});
it('updates live cleanup and approval summaries in the receipt transaction',async()=>{
    const {journal,manager,read}=await fixture();
    try{
        await journal.update(cleanup,()=>({state:'running'}));
        expect(await read()).toMatchObject({state:'running',stage:'cleanup'});
        await journal.update(cleanup,()=>({state:'succeeded'}));
        expect(await read()).toBeUndefined();
        const key=deliveryKey('b','m','s'),state={id:'d',scopeId:'s',steps:['deploy'],step:0,manualActions:['deploy']};
        await journal.update(key,()=>state);
        expect(await read()).toMatchObject({state:'waiting-confirmation',stage:'deploy',confirmationId:expect.any(String)});
        await journal.update(key,()=>({...state,step:1}));
        expect(await read()).toMatchObject({state:'completed'});
    }finally{await manager.dispose();}
});

it('migrates compact conversation rows and publishes consistent batched updates without proposal bodies',async()=>{
    const {conversationSummaries,conversationIndexKey}=await import('../src/kanban/conversation-index');
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),legacy=new KanbanAutomationJournal(fs);
        await legacy.open();
        await legacy.update('record-conversation:c',()=>({id:'c',boardId:'b',initialContext:'PRIVATE',phase:'prepared',binding:{projectId:'p',directory:'PRIVATE'}}));
        await legacy.update('decision-conversation-proposal:c',()=>({record:{title:'Start',content:'PRIVATE'}}));
        const baseline=await conversationSummaries(legacy,['c']);
        const journal=new KanbanAutomationJournal(fs,{projection:deliveryProjection});
        await journal.open();
        expect(await conversationSummaries(journal,['c'])).toEqual(baseline);
        await journal.updateMany([{key:'decision-native:c',change:()=>({sessionId:'s'})},
            {key:'decision-conversation-proposal:c',change:()=>({record:{title:'Updated',content:'PRIVATE'}})}]);
        const reads=vi.spyOn(journal,'getMany');
        expect(await conversationSummaries(journal,['c'])).toMatchObject([{title:'Updated',sessionId:'s',binding:{projectId:'p'}}]);
        expect(reads).toHaveBeenCalledExactlyOnceWith([conversationIndexKey('c')]);
        await journal.claim('record-conversation:c');
        expect(await conversationSummaries(journal,['c'])).toMatchObject([{navigation:{id:'c',binding:true,phase:'submitting'}}]);
        expect(JSON.stringify(await journal.get(conversationIndexKey('c')))).not.toContain('PRIVATE');
    }finally{await manager.dispose();}
});

it('uses settlement flags on reads, keeps job receipts authoritative and updates legacy verification entries',async()=>{
    const {jobsSettled}=await import('../src/kanban/review-settlement-index');
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),legacy=new KanbanAutomationJournal(fs);
        await legacy.open();
        await legacy.update('review-operation:job',()=>({phase:'settled',payload:'PRIVATE'}));
        await legacy.update('verification-entry:v',()=>({id:'v',boardId:'b',state:'pending',context:'PRIVATE'}));
        const journal=new KanbanAutomationJournal(fs,{projection:deliveryProjection});
        await journal.open();
        const reads=vi.spyOn(journal,'getMany');
        expect(await jobsSettled(journal,['job'],true)).toBe(true);
        expect(reads).toHaveBeenCalledExactlyOnceWith(['review-settled/1/job']);
        await journal.update('review-operation:job',()=>({phase:'prepared'}));
        expect(await jobsSettled(journal,['job'],true)).toBe(false);
        expect(await jobsSettled(journal,['job'],false)).toBe(false);
        expect(reads).toHaveBeenLastCalledWith(['review-operation:job']);
        expect(await journal.get('verification-list/1/verification-entry:v')).toEqual({id:'v',boardId:'b',state:'pending'});
        await journal.update('verification-entry:v',()=>({id:'v',boardId:'b',state:'passed'}));
        expect(await journal.get('verification-list/1/verification-entry:v')).toMatchObject({state:'passed'});
    }finally{await manager.dispose();}
});
