import {loadavg} from 'node:os';
import {expect, it, vi} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import {SessionCommand} from '@nestos/llm-session/contracts';
import {bindLocalApplicationServices} from '../src/host/application-services';
import {resumeTextSession} from '../src/configuration/text-session';
import {textRuntime} from './helpers/text-runtime';

const queryTool = 'superadmin_query_mail', readTool = 'superadmin_read_mail_body';
const scope = '^Mail acceptance$';
const previewBody = Array.from({length: 10}, (_, i) => `Preview line ${i + 1}\n`).join('');
const tail = 'Tail evidence outside the preview';

it('runs mail counts, preview, and full body through real managed conversations and their Kernel tools', async () => {
    const fixture = await textRuntime();
    const {runtime, fetch} = fixture;
    try {
        const files = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
        await files.driver.createFile({parentPath: '/source', name: 'sample.email', recursive: true,
            content: 'Subject: Mail acceptance\n\n' + previewBody + tail});
        const {sessionId} = await runtime.superadmin!.createSessionDraft({title: 'Mail acceptance'});
        await runtime.commandBus.execute(SessionCommand.Bind, {sessionId});
        await runTurn(fixture, sessionId, 1, '这封邮件有几封匹配？', 'cold');
        await runTurn(fixture, sessionId, 2, '看看这封邮件正文开头', 'warm');
        await runTurn(fixture, sessionId, 3, '读取这封邮件的完整正文', 'warm');
        await runTurn(fixture, sessionId, 4, '再次统计邮件数量', 'warm');
        expect(fetch.mock.calls).toHaveLength(14);
    } finally {await fixture.close();}
}, 20_000);

async function runTurn(fixture: Awaited<ReturnType<typeof textRuntime>>, sessionId: string, count: number, text: string, temperature: string) {
    const {runtime, fetch} = fixture, started = performance.now(), before = fetch.mock.calls.length;
    let exchange = 0;
    fetch.mockImplementation(async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as ModelRequest;
        return completion(request, scriptedTurn(request, count, ++exchange));
    });
    await runtime.commandBus.execute(SessionCommand.Send, {text, files: [], agentId: 'default'});
    await vi.waitFor(async () => {
        const {rounds} = await runtime.sessionRepository.readHistoryChain(sessionId);
        expect(rounds.filter(round => round.status === 'completed')).toHaveLength(count);
    }, {timeout: 4000, interval: 30});
    const elapsed = Math.round(performance.now() - started);
    expect(elapsed).toBeLessThan(5000);
    expect(fetch.mock.calls.length - before).toBe(count === 1 || count === 4 ? 3 : 4);
    console.info(JSON.stringify({operation: 'superadmin.mail.runtime', temperature, messages: 1, durationMs: elapsed,
        logicalAppCalls: 1, httpTransport: 0, modelFixtureExchanges: exchange, load1m: loadavg()[0]}));
}

interface ModelRequest {stream?: boolean; messages: Array<{role: string; content: string}>; tools?: Array<{function: {name: string}}>;}
function scriptedTurn(request: ModelRequest, turn: number, exchange: number) {
    if (exchange === 1) {
        expect(JSON.stringify(request.messages)).not.toContain(tail);
        expect(JSON.stringify(request.messages)).not.toContain('Preview line 10');
        expect(request.tools?.some(tool => tool.function.name === 'ToolSearch')).toBe(true);
        expect(request.tools?.some(tool => tool.function.name === readTool)).toBe(false);
        return call('ToolSearch', {query: 'select:' + [queryTool, readTool].join(',')});
    }
    if (exchange === 2) {
        const names = request.tools?.map(tool => tool.function.name);
        expect(names).toContain(queryTool);
        expect(names).toContain(readTool);
        return call(queryTool, {mode: turn === 1 || turn === 4 ? 'summary' : 'messages', subjectPattern: scope});
    }
    const output = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1)!.content);
    if (turn === 1 || turn === 4) {
        expect(output).toMatchObject({status: 'ok', matchingMessages: 1});
        return '邮件计数完成';
    }
    if (exchange === 3) {
        expect(request.tools?.some(tool => tool.function.name === readTool)).toBe(true);
        return call(readTool, {ref: output.items[0].ref, ...(turn === 3 ? {mode: 'full'} : {})});
    }
    expect(output.body).toBe(turn === 2 ? previewBody : previewBody + tail);
    expect(output.hasMore).toBe(turn === 2);
    return '邮件核对完成';
}

function call(name: string, args: object) {
    return {id: 'test-' + name, type: 'function', function: {name, arguments: JSON.stringify(args)}};
}

function completion(request: ModelRequest, reply: string | ReturnType<typeof call>) {
    const text = typeof reply === 'string', finish = text ? 'stop' : 'tool_calls';
    const message = {role: 'assistant', ...(text ? {content: reply} : {tool_calls: [reply]})};
    if (!request.stream) return Response.json({id: 'model-test', choices: [{index: 0, message, finish_reason: finish}]});
    const delta = text ? message : {...message, tool_calls: [{...reply, index: 0}]};
    const chunk = (value: object, reason: string | null) =>
        `data: ${JSON.stringify({id: 'model-test', choices: [{index: 0, delta: value, finish_reason: reason}]})}\n\n`;
    return new Response(chunk(delta, null) + chunk({}, finish) + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}

it('freezes sender matches and reads the exact set on a later turn without re-querying', async () => {
    const fixture = await textRuntime();
    const {runtime,fetch} = fixture;
    try {
        const files = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
        for (const [i,sender] of ['a','b','a'].entries()) await files.driver.createFile({parentPath:'/source',name:i+'.email',recursive:true,
            content:'From: '+sender+'@example.org\nSubject: Item '+i+'\n\nEvidence '+i});
        const {sessionId} = await runtime.superadmin!.createSessionDraft({title:'Collections'});
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const results: Array<{collectionId:string; items:{excerpt:string}[]}> = [];
        for (const name of ['mail_search','collection_analyze']) {
            let exchange = 0;
            fetch.mockImplementation(async (_url,init) => {
                const request = JSON.parse(String(init?.body)) as ModelRequest;
                if (!exchange++) return completion(request,call(name,results.length ? {collectionId:results[0].collectionId} : {sender:'a@example.org'}));
                results.push(JSON.parse(request.messages.filter(m => m.role==='tool').at(-1)!.content));
                return completion(request,'OK');
            });
            await runtime.commandBus.execute(SessionCommand.Send,{text:name,files:[],agentId:'default'});
            await vi.waitFor(()=>expect(results.length).toBe(name==='mail_search'?1:2),{timeout:6000});
            await vi.waitFor(async()=>expect((await runtime.sessionRepository.readHistoryChain(sessionId)).rounds
                .filter(r=>r.status==='completed')).toHaveLength(results.length),{timeout:4000});
            if (name==='mail_search') expect(results[0]).toMatchObject({total:2,selected:2,selectionComplete:true});
        }
        expect(results[1]).toMatchObject({read:2,failed:0,collectionId:results[0].collectionId});
        const svc=runtime.superadmin!;
        const preview=await managedTurn(fixture,fiftyMailFixture(),sessionId,3,'mail_delete',{collectionId:results[0].collectionId});
        expect(preview).toMatchObject({confirmationRequired:true,matched:2});
        const record=await svc.getConfirmation(preview.requestId);
        expect(record?.items).toHaveLength(2);
        const receipt=await svc.confirmAction({requestId:preview.requestId,expectedDigest:record!.digest});
        expect(receipt.status).toBe('succeeded');
        expect(await managedTurn(fixture,fiftyMailFixture(),sessionId,4,'mail_search',{})).toMatchObject({selected:1});
        expect(results[1].items.map((x:{excerpt:string})=>x.excerpt).sort()).toEqual(['Evidence 0','Evidence 2']);
    } finally {await fixture.close();}
},20000);

it.each([false,true])('requires Gmail confirmation without duplicate delivery on lost response=%s', async lost => {
    const access = {snapshot: async () => ({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken: async () => 'fixture',resolve:async () => ({refreshToken:'test'})};
    const fixture = await textRuntime(false, access as never);
    const {runtime,fetch} = fixture;
    try {
        const svc = runtime.superadmin!, {sessionId} = await svc.createSessionDraft({title:'Gmail'});
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        let sent = 0, exchange = 0;
        fetch.mockImplementation(async (url,init) => {
            if (String(url).endsWith('/profile')) return Response.json({emailAddress:'me@example.org'});
            if (String(url).endsWith('/messages/send')) {sent++; if(lost) throw Error('timeout'); return Response.json({id:'actual-receipt'});}
            return completion(JSON.parse(String(init?.body)), exchange++ ? 'Pending' : call('mail_google_propose',
                {connection:'one',action:'send',to:'recipient@example.org',subject:'Subject',body:'Review this'}));
        });
        await runtime.commandBus.execute(SessionCommand.Send,{text:'Prepare a draft for approval',files:[],agentId:'default'});
        await vi.waitFor(async()=>expect((await svc.listConfirmations({sessionId})).length).toBe(1),{timeout:5000});
        const [row] = await svc.listConfirmations({sessionId});
        expect(row.action).toBe('mail.google');
        expect(row.summary).not.toContain('Review this');
        expect(row.items[0].mailPreview).toMatchObject({account:'me@example.org',to:'recipient@example.org',body:'Review this'});
        expect(sent).toBe(0);
        const decision = {requestId:row.requestId,expectedDigest:row.digest};
        await expect(svc.confirmAction({...decision,expectedDigest:'stale'})).rejects.toMatchObject({code:'ECONFLICT'});
        expect(sent).toBe(0);
        const receipt = await svc.confirmAction(decision);
        expect(await svc.confirmAction(decision)).toEqual(receipt);
        expect(sent).toBe(1);
        if (lost) expect(receipt.status).toBe('unknown');
        else expect(JSON.stringify(receipt)).toContain('actual-receipt');
    } finally {await fixture.close();}
},15000);

function gmailFixture() {
    const messages = Array.from({length:12},(_,index)=>({id:'m'+index}));
    const counts = {lists:0,reads:0,active:0,peak:0};
    const respond = async (url: URL) => {
        if (url.pathname.endsWith('/profile')) return Response.json({emailAddress:'me@example.org'});
        if (url.pathname.endsWith('/messages')) {counts.lists++;return Response.json({messages});}
        const id = url.pathname.split('/').at(-1);
        if (url.searchParams.get('format') === 'full') {
            counts.reads++;counts.peak=Math.max(counts.peak,++counts.active);
            await new Promise(resolve=>setTimeout(resolve,20));counts.active--;
        }
        return Response.json({id,threadId:'thread',historyId:'1',internalDate:'123',
            payload:{headers:[{name:'Subject',value:'Report '+id}],mimeType:'text/plain',body:{data:btoa('Evidence '+id)}}});
    };
    return {counts,respond};
}
it('reads twelve Gmail previews with one search, one analysis and four bounded workers',async()=>{
    const access = {snapshot: async () => ({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken: async () => 'fixture',resolve:async () => ({refreshToken:'test'})};
    const fixture = await textRuntime(false,access as never);
    const {runtime,fetch} = fixture, {counts,respond} = gmailFixture();
    try {
        const {sessionId} = await runtime.superadmin!.createSessionDraft({title:'Gmail batch'});
        await runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const started = performance.now();
        let exchange=0, result:unknown;
        fetch.mockImplementation(async (url,init)=>{
            const target = new URL(String(url));
            if (target.hostname === 'gmail.googleapis.com') return respond(target);
            const request = JSON.parse(String(init?.body)) as ModelRequest;
            if (++exchange===1) return completion(request,call('mail_search',{connection:'one',query:'in:inbox'}));
            const row = JSON.parse(request.messages.filter(m=>m.role==='tool').at(-1)!.content);
            if (exchange===2) return completion(request,call('collection_analyze',{collectionId:row.collectionId}));
            result=row;
            return completion(request,'OK');
        });
        await runtime.commandBus.execute(SessionCommand.Send,{text:'Summarize my Gmail inbox',files:[],agentId:'default'});
        await vi.waitFor(async()=>expect((await runtime.sessionRepository.readHistoryChain(sessionId)).rounds
            .filter(r=>r.status==='completed')).toHaveLength(1),{timeout:8000});
        expect(result).toMatchObject({selected:12,read:12,failed:0,truncated:0});
        expect(counts).toEqual({lists:1,reads:12,active:0,peak:4});
        expect(exchange).toBe(3);
        console.info(JSON.stringify({operation:'gmail.batch.fixture',exchange,...counts,elapsedMs:Math.round(performance.now()-started)}));
    } finally {await fixture.close();}
},15000);

function fiftyMailFixture(failOnce?:string) {
    const changed=new Set<string>();
    const trashed:string[]=[],groups:string[][]=[],messages=Array.from({length:51},(_,i)=>({id:'mail'+i}));
    const counts={lists:0,reads:0,active:0,peak:0};
    function gmail(url:URL,method?:string) {
        const path=url.pathname.split('/messages/')[1];
        if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'me@example.org'});
        if(!path){counts.lists++;return Response.json({messages});}
        const [id,op]=path.split('/');
        if(op==='trash'&&method==='POST'){trashed.push(id);return Response.json({id,labelIds:['TRASH']});}
        if(url.searchParams.get('format')==='full'){
            counts.reads++;
            if(id===failOnce){failOnce=undefined;return new Response('',{status:503});}
        }
        return Response.json({id,threadId:id,historyId:changed.has(id)?'2':'1',internalDate:String(1000-Number(id.slice(4))),
            payload:{headers:[{name:'Subject',value:'Report '+id}],mimeType:'text/plain',body:{data:btoa('Proof-'+id)}}});
    }
    async function child(request:ModelRequest) {
        const evidence=JSON.stringify(request.messages).match(/Proof-mail\d+/g)??[];
        expect(request.tools??[]).toHaveLength(0);
        groups.push(evidence);
        counts.peak=Math.max(counts.peak,++counts.active);
        await new Promise(resolve=>setTimeout(resolve,220));counts.active--;
        return completion(request,'Batch findings '+evidence[0]?.slice(6)+' '+ '证据🙂'.repeat(550)+'x'.repeat(740)+' END');
    }
    return {gmail,groups,child,trashed,counts,changed};
}
type EvidenceFixture=ReturnType<typeof fiftyMailFixture>;
type MailRun=Awaited<ReturnType<typeof textRuntime>>;
async function managedTurn(run:MailRun,fixture:EvidenceFixture,sessionId:string,n:number,name:string,args:object) {
    let exchange=0;
    const results:string[]=[];
    run.fetch.mockImplementation(async (url,init)=>{
        const target=new URL(String(url));
        if(target.hostname==='gmail.googleapis.com')return fixture.gmail(target,init?.method);
        const request=JSON.parse(String(init?.body)) as ModelRequest;
        if(JSON.stringify(request.messages).includes('Proof-mail'))return fixture.child(request);
        if(!exchange++)return completion(request,call(name,args));
        results.push(request.messages.filter(m=>m.role==='tool').at(-1)!.content);
        return completion(request,'Done');
    });
    await run.runtime.commandBus.execute(SessionCommand.Send,{text:name,files:[],agentId:'default'});
    await vi.waitFor(async()=>expect((await run.runtime.sessionRepository.readHistoryChain(sessionId)).rounds
        .filter(r=>r.status==='completed')).toHaveLength(n),{timeout:12000});
    return JSON.parse(results[0]);
}
it('delegates the frozen fifty to five isolated child sessions before confirmation',async()=>{
    const access={snapshot:async()=>({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken:async()=>'fixture',resolve:async()=>({refreshToken:'test'})};
    const run=await textRuntime(false,access as never),fixture=fiftyMailFixture();
    try {
        const svc=run.runtime.superadmin!,{sessionId}=await svc.createSessionDraft({title:'Supervisor'});
        await run.runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const selected=await managedTurn(run,fixture,sessionId,1,'mail_search',{limit:50,connection:'one'});
        expect(selected).toMatchObject({selected:50,selectionComplete:true});
        const input={collectionId:selected.collectionId};
        const report=await managedTurn(run,fixture,sessionId,2,'session_batch',{input,batchSize:10,maxConcurrency:5,mode:'full',prompt:'Summarize'});
        expect(report).toMatchObject({total:50,completed:50,failed:0,unknown:0});
        expect(fixture.counts).toMatchObject({lists:1,reads:50});
        expect(fixture.counts.peak).toBeGreaterThan(1);
        expect(fixture.groups.map(items=>items.length)).toEqual([10,10,10,10,10]);
        expect(new Set(fixture.groups.flat()).size).toBe(50);
        expect(new Set(report.groups.map((g:{childSessionId:string})=>g.childSessionId)).size).toBe(5);
        const checked=await managedTurn(run,fixture,sessionId,3,'session_results',{batchId:report.batchId});
        expect(checked.groups).toEqual(report.groups);
        await verifyFrozenTrash(run,fixture,sessionId,input);
        await reattachChild(run,report.groups[0]);
        for(const group of report.groups) {
            expect((await run.runtime.sessionRepository.getManifest(group.childSessionId)).parentSessionId).toBe(sessionId);
            expect(group.summary).toContain('Batch findings');
            expect(group.summary.endsWith(' END')).toBe(true);
            expect(group.summaryTruncated).toBe(false);
        }
    } finally {await run.close();}
},35000);

async function reattachChild(run:MailRun,group:{childSessionId:string;summary:string}) {
    const sessionId=group.childSessionId,services=bindLocalApplicationServices(run.runtime);
    const history=await services.sessionRepository.readHistoryChain!(sessionId);
    const operationId=history.rounds[0].submission!.id,requests=run.fetch.mock.calls.length;
    const observation=await resumeTextSession(services,{sessionId,operationId});
    expect(observation).toBeDefined();
    try {expect(await observation!.read(AbortSignal.timeout(3000))).toBe(group.summary);}
    finally {await observation!.dispose();}
    expect(run.fetch.mock.calls).toHaveLength(requests);
}

async function verifyFrozenTrash(run:MailRun,fixture:EvidenceFixture,sessionId:string,input:object) {
    const svc=run.runtime.superadmin!;
    const preview=await managedTurn(run,fixture,sessionId,4,'mail_delete',input);
    expect(preview).toMatchObject({matched:50,confirmationRequired:true,operation:'gmail_trash'});
    const record=await svc.getConfirmation(preview.requestId);
    expect(record?.items).toHaveLength(50);
    expect(record?.items.every(row=>row.mailPreview?.action==='trash')).toBe(true);
    expect(fixture.trashed).toEqual([]);
    const decision={requestId:preview.requestId,expectedDigest:record!.digest};
    const result=await svc.confirmAction(decision);
    expect(result.status).toBe('succeeded');
    await svc.confirmAction(decision);
    expect(fixture.trashed).toEqual(Array.from({length:50},(_,i)=>'mail'+i));
    expect(fixture.counts.lists).toBe(1);
    console.info(JSON.stringify({operation:'session.batch.fifty',...fixture.counts,trashed:fixture.trashed.length}));
}

it('only retries the failed group and preserves successful child sessions',async()=>{
    const access={snapshot:async()=>({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken:async()=>'fixture',resolve:async()=>({refreshToken:'test'})};
    const run=await textRuntime(false,access as never),fixture=fiftyMailFixture('mail2');
    try {
        const {sessionId}=await run.runtime.superadmin!.createSessionDraft({title:'Supervisor'});
        await run.runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const {collectionId}=await managedTurn(run,fixture,sessionId,1,'mail_search',{limit:20,connection:'one'});
        const args={input:{collectionId},prompt:'Summarize'};
        const first=await managedTurn(run,fixture,sessionId,2,'session_batch',args);
        expect(first).toMatchObject({total:20,failed:10,completed:10});
        const status=await managedTurn(run,fixture,sessionId,3,'session_status',{batchId:first.batchId});
        expect(status.groups[1]).not.toHaveProperty('summary');
        const retry=await managedTurn(run,fixture,sessionId,4,'session_batch',{...args,retryOf:first.batchId});
        expect(retry).toMatchObject({total:20,failed:0,completed:20});
        expect(retry.groups[1]).toEqual(first.groups[1]);
        expect(fixture.counts).toMatchObject({lists:1,reads:23});
        expect(fixture.groups).toHaveLength(2);
    } finally {await run.close();}
},30000);

it('withholds the Gmail mutation for a message that changed after preview',async()=>{
    const access={snapshot:async()=>({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken:async()=>'fixture',resolve:async()=>({refreshToken:'test'})};
    const run=await textRuntime(false,access as never),fixture=fiftyMailFixture();
    try {
        const svc=run.runtime.superadmin!,{sessionId}=await svc.createSessionDraft({title:'Supervisor'});
        await run.runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const {collectionId}=await managedTurn(run,fixture,sessionId,1,'mail_search',{limit:2,connection:'one'});
        const {requestId}=await managedTurn(run,fixture,sessionId,2,'mail_delete',{collectionId});
        const record=await svc.getConfirmation(requestId);
        fixture.changed.add('mail0');
        const receipt=await svc.confirmAction({requestId,expectedDigest:record!.digest});
        expect(receipt.status).toBe('partial');
        expect(receipt.items[0]).toMatchObject({status:'failed',code:'MAIL_MESSAGE_CHANGED'});
        expect(fixture.trashed).toEqual(['mail1']);
    } finally {await run.close();}
},20000);

it('reads the latest local messages without touching a revoked Gmail connection',async()=>{
    const accessToken=vi.fn(async()=>{throw new Error('TOOL_AUTH_REAUTHORIZE_REQUIRED');});
    const access={snapshot:async()=>({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken,resolve:vi.fn()};
    const run=await textRuntime(false,access as never),fixture=fiftyMailFixture();
    try {
        const files=await run.runtime.vfs.openFileSystem(workspaceRoot('emails'));
        for(let i=0;i<51;i++) await files.driver.createFile({parentPath:'/source',name:i+'.email',recursive:true,
            content:'From: test@example.org\nDate: '+new Date(Date.UTC(2026,0,i+1)).toUTCString()+'\nSubject: Shared\n\nLocal '+i});
        const {sessionId}=await run.runtime.superadmin!.createSessionDraft({title:'Local'});
        await run.runtime.commandBus.execute(SessionCommand.Bind,{sessionId});
        const selected=await managedTurn(run,fixture,sessionId,1,'mail_search',{limit:50});
        expect(selected).toMatchObject({selected:50,selectionComplete:true});
        const result=await managedTurn(run,fixture,sessionId,2,'collection_read',
            {collectionId:selected.collectionId,mode:'full',offset:0,limit:1});
        expect(result).toMatchObject({read:1,failed:0});
        expect(JSON.stringify(result)).toContain('Local 50');
        expect(accessToken).not.toHaveBeenCalled();
        expect(fixture.counts.lists).toBe(0);
    } finally {await run.close();}
},30000);
