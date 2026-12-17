import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function measure(browser,origin,source,input) {
    const page=await browser.newPage({clientCertificates:[{origin,certPath:join(root,'priv/cert/client.crt'),
        keyPath:join(root,'priv/cert/client.key')}],ignoreHTTPSErrors:origin.includes('127.0.0.1')});
    let requests=0;
    try {
        await page.route(origin+'/__diagnostic',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
        page.on('request',req=>{if(req.url().includes('/api/'))requests++;});
        await page.goto(origin+'/__diagnostic');
        await page.addScriptTag({content:source});
        const results=await page.evaluate(input=>window.live(input),input);
        console.log(JSON.stringify({origin,operationId:input.operationId,requests,results}));
    } finally {await page.close();}
}
async function run(id) {
    if(!/^[a-f0-9-]{36}$/.test(id)) throw Error('REPLAY_ID_INVALID');
    const {sessionId,operationId,record}=JSON.parse(await readFile(join(homedir(),'.local/state/nestos/session-replay',id+'.json'),'utf8'));
    const bundle=await build({entryPoints:[fileURLToPath(new URL('live.ts',import.meta.url))],bundle:true,write:false,
        format:'iife',platform:'browser',loader:{'.css':'empty'},logLevel:'silent'});
    const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
    try {
        for(const origin of ['https://127.0.0.1:2000','https://ai.wsue.top'])
            await measure(browser,origin,bundle.outputFiles[0].text,{sessionId,operationId,requestId:record.requestId});
    } finally {await browser.close();}
}
run(process.argv[2]).catch(error=>{
    console.error('LIVE_REPLAY_FAILED',error.errors?.map(e=>e.text)??error.name);process.exitCode=1;
});
