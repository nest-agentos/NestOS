import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';

const {values:options}=parseArgs({options:{origin:{type:'string'},connection:{type:'string'},model:{type:'string'},
    journal:{type:'string'},start:{type:'boolean',default:false}}});
if(!options.origin || !options.connection || !options.model || !options.journal) throw Error('Supply --origin, --connection, --model and --journal.');
const {origin}=new URL(options.origin), list=origin+'/#/workbench/root/swarm/chains';
const cert=JSON.parse(await readFile('nestos.json')).http.certDir.replace(/^~(?=\/)/,homedir());
const {chromium}=await import(process.env.NESTOS_PLAYWRIGHT_MODULE ?? 'playwright-core');
await mkdir(options.journal,{recursive:true,mode:0o700});
const browser=await chromium.launch({executablePath:process.env.NESTOS_CHROMIUM_EXECUTABLE,headless:true,args:['--disable-dev-shm-usage']});
const ctx=await browser.newContext({locale:'zh-CN',ignoreHTTPSErrors:true,clientCertificates:[{origin,certPath:join(cert,'client.crt'),keyPath:join(cert,'client.key')}]});
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const response=(page,name)=>page.waitForResponse(r=>r.url().endsWith('/roomWorkflows.'+name) && r.request().method()==='POST',{timeout:30000});
const audit=(trial,message)=>console.log(JSON.stringify({time:new Date().toISOString(),trial,...message}));
function checkMembers(preview) {
    const members=preview.resolvedPlan.nodes.flatMap(n=>n.executor.settings?.members ?? []);
    if(!members.length || members.some(m=>m.modelId!==options.model || m.target.id!==options.connection)) throw Error('UNEXPECTED_MODEL_BINDING');
}
async function inspect(page,trial,scenario) {
    await page.goto(list);
    await button(page,'大促防超卖演示').click();
    await page.getByLabel('剧本').selectOption(scenario);
    await page.getByLabel('模型连接').selectOption(options.connection);
    const pending=response(page,'preview');
    await button(page,'核对各阶段成员').click();
    const preview=await (await pending).json();checkMembers(preview);
    audit(trial,{stage:'preview',nodes:preview.resolvedPlan.nodes.map(n=>n.nodeId),digest:preview.confirmDigest});
    return preview;
}
async function start(page,trial,scenario,file) {
    const preview=await inspect(page,trial,scenario);
    if(!options.start) return;
    // Persist the exact first-party command before forwarding it. An interrupted trial keeps its identity.
    let accepted;
    await page.route('**/api/v1/bus/command/roomWorkflows.change',async route=>{
        const command=route.request().postDataJSON();
        accepted={origin,connection:options.connection,model:options.model,scope:{projectId:'root',runId:command.runId,branchId:command.branchId},command};
        await writeFile(file,JSON.stringify(accepted),{mode:0o600,flag:'wx'});
        await route.continue();
    },{times:1});
    const pending=response(page,'change');await button(page,'确认所有成员并开始').click();
    const receipt=await (await pending).json();
    if(receipt.status!=='succeeded' || accepted?.command.confirmDigest!==preview.confirmDigest) throw Error('START_RECEIPT_MISMATCH');
    await page.waitForURL(u=>u.hash.includes(accepted.scope.runId));
    return accepted;
}
async function approve(page,trial) {
    const pending=response(page,'preview');
    await button(page,'核对子编排').click();
    const preview=await (await pending).json();checkMembers(preview);
    const nodes=preview.resolvedPlan.nodes.map(n=>n.nodeId);
    if(JSON.stringify(nodes)!==JSON.stringify(['Swarm_Evidence','Swarm_Architect','Gate_CitationCheck','Swarm_Synthesizer'])) throw Error('UNEXPECTED_PROPOSAL');
    const changed=response(page,'change');await button(page,'确认并执行子编排').click();
    if((await (await changed).json()).status!=='succeeded') throw Error('APPROVAL_FAILED');
    audit(trial,{stage:'approved',nodes});
}
async function query(page,name,scope,extra={}) {
    const res=await page.request.post(origin+'/api/v1/bus/query/roomWorkflows.'+name,{data:{...scope,...extra,operationId:crypto.randomUUID()}});
    if(!res.ok()) throw Error('QUERY_FAILED '+name+' '+res.status());
    return res.json();
}
async function outcome(page,scenario,scope,view,rows) {
    const current=rows.filter(r=>!rows.some(n=>n.nodeId===r.nodeId && n.scopeTag===r.scopeTag && n.attemptSeq>r.attemptSeq));
    const failed=current.find(r=>['blocked','canceled','paused_auth'].includes(r.status));
    if(failed) return failed.errorCode ?? failed.status;
    const architect=rows.filter(r=>r.nodeId==='Swarm_Architect');
    if(scenario==='revision') {
        if(architect.length!==2 || new Set(architect.map(r=>r.roomId)).size!==2) return 'REVISION_NOT_OBSERVED';
        const held=rows.find(r=>r.nodeId==='Swarm_Critic' && r.attemptSeq===2 && r.status==='waiting_approval');
        if(held?.errorCode==='MAX_ITERATIONS_REACHED' && !rows.some(r=>r.nodeId==='Gate_CitationCheck')) return 'revision-limit-confirmed';
    }
    if(current.some(r=>r.status!=='completed')) return 'UNEXPECTED_TERMINAL_STATE';
    const final=current.find(r=>view.plan.nodes.find(n=>n.nodeId===r.nodeId)?.executor.settings?.title==='Swarm_Synthesizer');
    if(!final?.publishedSnapshotId) return 'MISSING_FINAL_SNAPSHOT';
    const snapshot=await query(page,'readSnapshot',scope,{snapshotId:final.publishedSnapshotId});
    return snapshot.entries.some(e=>e.kind==='decision' && e.status==='active')?'completed':'MISSING_FINAL_DECISION';
}
async function observe(page,trial,scope,scenario) {
    const link=list+'/'+scope.runId+'/'+scope.branchId;await page.goto(link);
    let previous;
    for(let i=0;i<380;i++) {
        const view=await query(page,'readBranch',scope),rows=view.invocations.filter(r=>r.nodeId!=='$input');
        const stages=rows.map(r=>[view.plan.nodes.find(n=>n.nodeId===r.nodeId)?.executor.settings?.title ?? r.nodeId,r.attemptSeq,r.status,r.errorCode ?? '']);
        if(JSON.stringify(stages)!==previous){audit(trial,{link,stages,budget:view.budget});previous=JSON.stringify(stages);}
        if(rows.some(r=>r.proposedPlan && r.status==='waiting_approval')) {await approve(page,trial);continue;}
        if(rows.length && rows.every(r=>!['running','pending','queued','canceling'].includes(r.status))) {
            await page.reload();
            const board=button(page,'黑板').last();
            if(await board.isVisible()){await board.click();await page.locator('.room-workflow-review article').first().waitFor({timeout:10000,state:'attached'});}
            await report(page,trial,scope,rows);
            return outcome(page,scenario,scope,view,rows);
        }
        await page.waitForTimeout(5000);
    }
    return 'timeout';
}
async function report(page,trial,scope,rows) {
    for(const row of rows) {
        const spans=await query(page,'listAudit',scope,{invocationId:row.invocationId,kind:'tool',limit:100}),tools={};
        for(const span of spans) {
            const {payload}=await query(page,'readAudit',scope,{spanId:span.spanId}),op=payload.toolExchange;
            if(!op)continue;
            const key=op.name+(op.output?.error?' ('+op.output.error+')':'');tools[key]=(tools[key] ?? 0)+1;
        }
        audit(trial,{node:row.nodeId,invocation:row.invocationId,room:row.roomId,snapshot:row.publishedSnapshotId,span:spans[0]?.spanId,tools});
    }
}
async function trial(name,scenario) {
    const page=await ctx.newPage(),file=join(options.journal,name+'.json');
    try {
        const saved=await readFile(file,'utf8').then(JSON.parse).catch(e=>{if(e.code!=='ENOENT')throw e;});
        if(saved && (saved.origin!==origin || saved.model!==options.model || saved.connection!==options.connection)) throw Error('JOURNAL_TARGET_CHANGED');
        const record=saved ?? await start(page,name,scenario,file);
        return record && options.start?await observe(page,name,record.scope,scenario):'previewed';
    } finally {await page.close();}
}
try {
    const states=[];
    for(const n of [1,2]) {
        const results=await Promise.allSettled(['proposal','revision'].map(s=>trial(s+'-'+n,s)));
        states.push(...results.map(r=>r.status==='fulfilled'?r.value:'BROWSER_TRIAL_FAILED '+String(r.reason?.message ?? 'unknown').slice(0,180)));
    }
    console.log(JSON.stringify({states}));if(states.some(s=>!['completed','revision-limit-confirmed','previewed'].includes(s)))process.exitCode=2;
} finally {await browser.close();}
