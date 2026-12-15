import {expect, it} from 'vitest';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createCertificates, initializeAuthRoot, loadCertificates, startHost} from '@nestos/node-host/http';
import {openCliApplication} from '../../cli/src/application-host';
import {locateApproval} from '../../cli/src/approval-locator';
import {authenticatedFetch} from './tls-fixture';

async function fixture(temp: string) {
    const root = path.join(temp,'data'), usersDir = path.join(root,'home');
    const certs = path.join(temp,'certs'), staticDir = path.join(temp,'ui');
    await createCertificates(certs,['127.0.0.1']);
    await initializeAuthRoot({root, usersDir});
    await mkdir(staticDir);
    await writeFile(path.join(staticDir,'index.html'),'<title>Test</title>');
    const host = await startHost({authMode:'multi-user', usersDir, root, staticDir, port:0, host:'127.0.0.1', backlog:32,
        certificates: await loadCertificates(certs), auditFile: path.join(temp,'audit.jsonl'), authDir:path.join(temp,'auth'),
        sidecar:path.join(root,'_meta')});
    const origin = 'https://127.0.0.1:' + (host.server.address() as {port:number}).port;
    const login = {connect:origin,clientCert:path.join(certs,'client.crt'),clientKey:path.join(certs,'client.key'),caCert:path.join(certs,'ca.crt')};
    return {host, origin, login, certs};
}

async function proposeArchive(origin: string, fetcher: typeof fetch, sessionId: string, target: string) {
    const headers = {origin,'content-type':'application/json'};
    const issued = await fetcher(origin+'/api/mcp/grants',{method:'POST',headers,body:JSON.stringify({
        action:'issue',clientId:'locator',sessionId,branch:'main',scopes:['session.catalog.read','session.archive.propose'],ttlSeconds:120})});
    expect(issued.status).toBe(200);
    const auth = await issued.json() as {token:string};
    const call = await fetcher(origin+'/api/mcp',{method:'POST',headers:{...headers,authorization:'Bearer '+auth.token},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'fs_archive',
            arguments:{path:'/sessions/'+target,operationId:'archive-pending'}}})});
    const body = await call.json() as {result:{content:{text:string}[];isError?:boolean}};
    expect(body.result.isError).not.toBe(true);
    const {confirmationCode} = JSON.parse(body.result.content[0].text) as {confirmationCode:string};
    expect(confirmationCode).toMatch(/^[a-f0-9]{64}$/);
    return confirmationCode;
}

it('locates an authenticated proposal, hides previews and never submits a decision', async () => {
    const temp = await mkdtemp(path.join(tmpdir(),'nestos-approval-'));
    const {host,origin,login,certs} = await fixture(temp);
    let app: Awaited<ReturnType<typeof openCliApplication>> | undefined;
    const auth = await authenticatedFetch(certs);
    try {
        app = await openCliApplication(login);
        const service = app.client.backend.superadmin!;
        const {sessionId} = await service.createSessionDraft({title:'Source'});
        const {sessionId:target} = await service.createSessionDraft({title:'Sensitive archive target'});
        const code = await proposeArchive(origin,auth.fetcher,sessionId,target);
        const result = await locateApproval([code],login);
        expect(result).toMatchObject({status:'pending_confirmation',matched:1,
            workbench:origin+'/#/workbench/root/session/'+sessionId+'?branch=main'});
        expect(JSON.stringify(result)).not.toContain('Sensitive archive target');
        expect(JSON.stringify(result)).not.toContain(code);
        expect((await service.getConfirmation(code))?.status).toBe('pending');
        await service.rejectAction(code);
        await expect(locateApproval([code],login)).rejects.toThrow('不可用');
    } finally {
        auth.close(); await app?.close(); await host.close(); await rm(temp,{recursive:true,force:true});
    }
},30_000);

it('rejects a locator without mTLS or with local, approval, non-HTTPS or redirection arguments', async () => {
    const input = ['b'.repeat(64)], credentials = {clientCert:'none',clientKey:'none',caCert:'none'};
    await expect(locateApproval(input,{})).rejects.toThrow('独立');
    await expect(locateApproval(input,{approve:true})).rejects.toThrow('仅用于查找');
    await expect(locateApproval(input,{profile:'desktop'})).rejects.toThrow('仅用于查找');
    await expect(locateApproval(['bad'],{})).rejects.toThrow('确认码');
    for (const connect of ['http://localhost','https://u:p@localhost','https://localhost/api/mcp','https://localhost/?url=other'])
        await expect(locateApproval(input,{connect,...credentials})).rejects.toThrow('不可用');
});
