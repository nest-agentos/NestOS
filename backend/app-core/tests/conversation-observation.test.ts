import {afterEach, expect, it, vi} from 'vitest';
import {RoundLog} from '@nestos/llm-session';
import {openApplicationView} from '../src/host';
import {textRuntime} from './helpers/text-runtime';
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();vi.restoreAllMocks();});
it('joins an active host run with its current text, follows new chunks and observes completion', async () => {
    const f = await textRuntime(); cleanup.push(f.close);
    const id = f.input.sessionId;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    f.fetch.mockImplementationOnce(async () => new Response(new ReadableStream({start(controller){stream = controller;}}),
        {headers: {'content-type': 'text/event-stream'}}));
    const send = (content: string) => stream.enqueue(new TextEncoder().encode(
        `data: ${JSON.stringify({id:'response',choices:[{index:0,delta:{role:'assistant',content},finish_reason:null}]})}\n\n`));
    const pending = f.view.backend.generateText(f.input);
    try {
        await vi.waitFor(() => expect(stream).toBeDefined(), {timeout: 10000});
        send('Before join');
        await vi.waitFor(() => expect(JSON.stringify(f.runtime.conversationObservation?.activeSnapshot(id))).toContain('Before join'));
        const reader = await openApplicationView(f.runtime); cleanup.push(() => reader.close());
        const session = await reader.backend.openSessionView(id); cleanup.push(() => session.dispose());
        const manager = reader.services.sessionManager, events = vi.fn();
        const stop = manager.onEvent(events); cleanup.push(async () => stop());
        const initial = await session.activate('main');
        expect(JSON.stringify(initial.snapshot)).toContain('Before join');
        events.mockClear();
        send(' and after');
        await vi.waitFor(() => expect(JSON.stringify(manager.getSnapshot())).toContain('Before join and after'));
        expect(events).toHaveBeenCalled();
        stream.enqueue(new TextEncoder().encode('data: {"id":"response","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')); stream.close();
        expect(await pending).toBe('Before join and after');
        await vi.waitFor(() => expect(manager.getSnapshot().isRunning).toBe(false));
    } finally { await f.view.backend.cancelTextGeneration(f.input.operationId); await pending.catch(() => {}); }
}, 20000);
it('shows background generation thinking and content in a separately opened Session before completion',async()=>{
 const f=await textRuntime();cleanup.push(f.close);
 const reader=await openApplicationView(f.runtime);cleanup.push(()=>reader.close());
 const session=await reader.backend.openSessionView(f.input.sessionId);cleanup.push(()=>session.dispose());await session.activate('main');
 let stream!:ReadableStreamDefaultController<Uint8Array>;
 f.fetch.mockImplementationOnce(async()=>new Response(new ReadableStream({start(controller){stream=controller;}}),{headers:{'content-type':'text/event-stream'}}));
 const events:unknown[]=[];const stop=reader.services.sessionManager.onEvent(event=>events.push(event));
 const pending=f.view.backend.generateText(f.input);
 try{
  await vi.waitFor(()=>expect(stream).toBeDefined(),{timeout:10000});
  const send=(delta:unknown,finish_reason:string|null=null)=>stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({id:'response',choices:[{index:0,delta,finish_reason}]})}\n\n`));
  send({role:'assistant',reasoning_content:'Visible thinking'});
  send({content:'Visible partial draft'});
  await vi.waitFor(()=>expect(JSON.stringify(reader.services.sessionManager.getSnapshot())).toContain('Visible partial draft'),{timeout:10000});
  expect(JSON.stringify(reader.services.sessionManager.getSnapshot())).toContain('Visible thinking');expect(events.length).toBeGreaterThan(0);
  send({},'stop');stream.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));stream.close();
  expect(await pending).toBe('Visible partial draft');
  await vi.waitFor(()=>expect(events).toContainEqual({type: 'history:refreshed', payload: {}}));
  expect(reader.services.sessionManager.getSnapshot().isRunning).toBe(false);
  await vi.waitFor(()=>expect(JSON.stringify(reader.services.sessionManager.getSnapshot())).toContain('Visible partial draft'));
 }finally{stop();await f.view.backend.cancelTextGeneration(f.input.operationId);await pending.catch(()=>{});}
},20000);
it('isolates observed sessions and releases both subscriptions when the reader closes',async()=>{
 const {observeConversation}=await import('../src/host/conversation-observation');
 let remote!:(id:string,event:any,snapshot:any)=>void;let local!:(event:any)=>void;
 const localStop=vi.fn(),remoteStop=vi.fn(),snapshot={sessionId:'one',isRunning:false,view:{manifest:{currentBranch:'main'}}};
 const manager={getSnapshot:()=>snapshot,onGlobalEvent:vi.fn(),onEvent:(listener:any)=>{local=listener;return localStop;}};
 const observed=observeConversation(manager as never,{subscribe:listener=>{remote=listener;return remoteStop;}}),listener=vi.fn();
 const stop=observed.onEvent(listener);
 remote('two',{type:'message:updated'},{...snapshot,sessionId:'two',isRunning:true});expect(listener).not.toHaveBeenCalled();
 remote('one',{type:'message:updated'},{...snapshot,isRunning:true,view:{manifest:{currentBranch:'other'}}});expect(listener).not.toHaveBeenCalled();
 remote('one',{type:'message:updated'},{...snapshot,isRunning:true});expect(observed.getSnapshot().isRunning).toBe(true);
 local({type:'session:bound'});expect(observed.getSnapshot().isRunning).toBe(false);
 const complete={...snapshot,sessions:[{role:'assistant',content:'Completed while attaching'}]};
 remote('one',{type:'instructions:changed'},complete);expect(observed.getSnapshot()).toBe(snapshot);
 remote('one',{type:'message:appended'},complete);expect(observed.getSnapshot()).toBe(complete);
 stop();expect(localStop).toHaveBeenCalledOnce();expect(remoteStop).toHaveBeenCalledOnce();
});

it('does not regress active local or remote snapshots on stale cross-context events', async () => {
    const { observeConversation } = await import('../src/host/conversation-observation');
    let remote!: (id: string, event: any, snapshot: any) => void;
    let local!: (event: any) => void;
    const localStop = vi.fn(), remoteStop = vi.fn();
    let localSnap: any = { sessionId: 'one', isRunning: true, sessions: [{ id: '1' }, { id: '2' }], view: { manifest: { currentBranch: 'main', revision: 4 } } };
    const manager = { getSnapshot: () => localSnap, onGlobalEvent: vi.fn(), onEvent: (listener: any) => { local = listener; return localStop; } };
    const observed = observeConversation(manager as never, { subscribe: listener => { remote = listener; return remoteStop; } });
    const listenerA = vi.fn(), listenerB = vi.fn();
    const stopA = observed.onEvent(listenerA), stopB = observed.onEvent(listenerB);
    // While local is actively running, an idle stale remote event must be ignored
    remote('one', { type: 'history:refreshed' }, { sessionId: 'one', isRunning: false, sessions: [{ id: '1' }], view: { manifest: { currentBranch: 'main', revision: 2 } } });
    expect(observed.getSnapshot()).toBe(localSnap);
    expect(listenerA).not.toHaveBeenCalled();
    // When local is idle, a stale idle remote snapshot (older revision) must still be ignored
    localSnap = { ...localSnap, isRunning: false };
    remote('one', { type: 'history:refreshed' }, { sessionId: 'one', isRunning: false, sessions: [{ id: '1' }], view: { manifest: { currentBranch: 'main', revision: 2 } } });
    expect(observed.getSnapshot()).toBe(localSnap);
    // When remote is actively streaming, an idle local event must not wipe mirrored, and releasing one listener keeps mirrored alive
    const streaming = { sessionId: 'one', isRunning: true, sessions: [{ id: '1' }, { id: '2' }, { id: '3' }], view: { manifest: { currentBranch: 'main', revision: 4 } } };
    remote('one', { type: 'message:updated' }, streaming);
    expect(observed.getSnapshot()).toBe(streaming);
    local({ type: 'history:refreshed' });
    expect(observed.getSnapshot()).toBe(streaming);
    stopA();
    expect(observed.getSnapshot()).toBe(streaming);
    expect(localStop).not.toHaveBeenCalled();
    stopB();
    expect(localStop).toHaveBeenCalledOnce();
    expect(remoteStop).toHaveBeenCalledOnce();
});

it('refreshes committed history without reopening or rebinding the Session', async () => {
    const f = await textRuntime(); cleanup.push(f.close);
    const id = f.input.sessionId;
    const reader = await openApplicationView(f.runtime); cleanup.push(() => reader.close());
    const view = await reader.backend.openSessionView(id); cleanup.push(() => view.dispose()); await view.activate('main');
    const manager = reader.services.sessionManager, events = vi.fn();
    const unsubscribe = manager.onEvent(events);
    try {
        await new RoundLog(f.runtime.sessionRepository, id).append('main', {
            id: 'committed', sessionId: id, historyParentIds: [], executions: [], status: 'completed', origin: 'user',
            createdAt: 1, completedAt: 2, input: [{role: 'user', content: 'Question'}],
            output: [{role: 'assistant', content: 'Committed answer'}],
        });
        expect(manager.getSessions()).toHaveLength(0);
        await expect(manager.refreshHistory!(id, 'other')).rejects.toMatchObject({code: 'ABORTED'});
        await manager.refreshHistory!(id, 'main');
        expect(manager.id).toBe(id);
        expect(JSON.stringify(manager.getSessions())).toContain('Committed answer');
        expect(events).toHaveBeenCalledWith({type: 'history:refreshed', payload: {}});
    } finally {unsubscribe();}
});
