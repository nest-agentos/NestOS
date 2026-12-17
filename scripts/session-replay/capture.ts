import {randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openCliApplication} from '../../apps/cli/src/application-host';

const root=fileURLToPath(new URL('../../',import.meta.url));
const [sessionId,operationId]=process.argv.slice(2);
const directory=join(homedir(),'.local/state/nestos/session-replay');
const cert=(name:string)=>resolve(root,'priv/cert',name);
const valid=(value:unknown)=>typeof value==='string' && /^[A-Za-z0-9_.-]{1,160}$/.test(value);

async function timeline(createdAt:number) {
    const events=[];
    const lines=createInterface({input:createReadStream('/var/log/nestos/httpd.audit.jsonl')});
    for await (const line of lines) {
        if (!line.includes(sessionId)) continue;
        let row;
        try {row=JSON.parse(line);} catch {continue;}
        if (row.sessionId!==sessionId || !valid(row.operation) || !valid(row.operationId) || !valid(row.result)) continue;
        const at=Date.parse(row.time);
        if (!Number.isFinite(at) || at<createdAt-3600000 || at>createdAt+60000) continue;
        events.push({at,operation:row.operation,operationId:row.operationId,result:row.result,durationMs:row.durationMs});
    }
    return events.sort((a,b)=>a.at-b.at);
}

async function capture() {
    if (!valid(sessionId)||!valid(operationId)) throw Error('REPLAY_INPUT_INVALID');
    const host=await openCliApplication({connect:'https://127.0.0.1:2000',clientCert:cert('client.crt'),
        clientKey:cert('client.key'),caCert:cert('ca.crt')} as Parameters<typeof openCliApplication>[0],undefined,true);
    try {
        const {backend,services}=host.client;
        const [manifest,records]=await Promise.all([services.sessionRepository.getManifest(sessionId),
            backend.superadmin!.listConfirmations({sessionId,limit:100})]);
        const record=records.find(row=>row.operationId===operationId && row.sessionId===sessionId);
        if (!record) throw Error('REPLAY_CONFIRMATION_UNAVAILABLE');
        const {createdAt}=record,branchId=randomUUID();
        const before=records.filter(row=>row.createdAt<createdAt && row.sessionId===sessionId).slice(0,29);
        const events=await timeline(createdAt);
        const state={version:1,branchId,sessionId,operationId,createdAt,sourceBranch:manifest.currentBranch,
            capturedAt:Date.now(),head:manifest.currentHead,before,record,events};
        await mkdir(directory,{recursive:true,mode:0o700});
        await writeFile(join(directory,branchId+'.json'),JSON.stringify(state),{flag:'wx',mode:0o600});
        console.log(JSON.stringify({branchId,operationId,stage:'capture',result:'success',count:record.items.length,events:events.length}));
    } finally {await host.close();}
}
capture().catch(error=>{console.error('REPLAY_CAPTURE_FAILED',valid(error.code)?error.code:'UNAVAILABLE');process.exitCode=1;});
