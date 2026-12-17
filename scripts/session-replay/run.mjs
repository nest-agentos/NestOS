import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

async function branch(id) {
    if(!/^[a-f0-9-]{36}$/.test(id)) throw Error('REPLAY_ID_INVALID');
    const path=join(homedir(),'.local/state/nestos/session-replay',id+'.json');
    const data=JSON.parse(await readFile(path,'utf8'));
    if(data.version!==1 || data.branchId!==id || data.sessionId!==data.record.sessionId ||
        data.operationId!==data.record.operationId || data.record.status!=='pending') throw Error('REPLAY_STATE_INVALID');
    const {record,sessionId,createdAt,before}=data;
    return {record,sessionId,createdAt,before};
}
async function run(id,delay) {
    const state=await branch(id);
    if(!Number.isInteger(delay)||delay<0||delay>30000) throw Error('REPLAY_DELAY_INVALID');
    const bundle=await build({entryPoints:[fileURLToPath(new URL('runner.ts',import.meta.url))],
        bundle:true,write:false,format:'iife',platform:'browser',loader:{'.css':'empty'},logLevel:'silent'});
    const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
    try {
        const page=await browser.newPage({serviceWorkers:'block',offline:true});
        let requests=0;
        await page.route('**/*',route=>{requests++;return route.abort();});
        await page.setContent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\';script-src \'unsafe-inline\';style-src \'unsafe-inline\'"><body></body>');
        await page.addScriptTag({content:bundle.outputFiles[0].text});
        for (const inline of [false,true,true,false,true,false]) {
            const metrics=await page.evaluate(([state,inline,delay])=>window.replay(state,inline,delay),[state,inline,delay]);
            if(requests) throw Error('REPLAY_NETWORK_BLOCKED');
            console.log(JSON.stringify({branchId:id,operationId:state.record.operationId,stage:'paint',result:'success',
                count:state.record.items.length,requests,delay,...metrics}));
        }
    } finally {await browser.close();}
}
run(process.argv[2],Number(process.argv[3]??0)).catch(error=>{
    console.error(/^REPLAY_[A-Z_]+$/.test(error.message)?error.message:'REPLAY_FAILED',error.errors?.map(e=>e.text)??error.name);
    process.exitCode=1;
});
