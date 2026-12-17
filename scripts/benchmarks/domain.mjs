import {randomUUID} from 'node:crypto';
import {isIPv6} from 'node:net';
import {loadavg} from 'node:os';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';
import {createPerformanceMeasurement} from '../performance-budget.mjs';

import {assessSessionStartup, sessionStartupRequests} from '../session-startup-budget.mjs';

const operationId = randomUUID();
const domain = 'https://ai.wsue.top', local = 'https://127.0.0.1:2000';
const session = process.env.NESTOS_PERF_SESSION;
const certPath = 'priv/cert/client.crt', keyPath = 'priv/cert/client.key';
const log = data => console.log(JSON.stringify({operation:'domain.performance', operationId, ...data}));
const round = Math.round;

function health(origin, path, route = []) {
    const ca = origin === local ? ['--cacert','priv/cert/ca.crt'] : [];
    const args = ['-q','-fsS',...route,'--max-time','12','--cert',certPath,'--key',keyPath,...ca,
        '-w','\t%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{num_connects} %{http_version}\\n'];
    const urls = Array(3).fill(origin+'/api/health');
    const rows = execFileSync('curl',[...args,...urls],{encoding:'utf8',timeout:40000,stdio:['ignore','pipe','pipe']});
    return rows.trim().split('\n').map((line,index)=>{
        const [json,times] = line.split('\t'), {version,ready} = JSON.parse(json);
        if (!ready || !version) throw Error('SERVICE_NOT_READY');
        const [dns,tcp,tls,first,total,connections,http] = times.split(' ').map(Number);
        log({stage:'health',path,index,version,state:connections?'new':'reused',http,dnsMs:round(dns*1000),
            tcpMs:round((tcp-dns)*1000),tlsMs:round((tls-tcp)*1000),firstByteMs:round(first*1000),durationMs:round(total*1000)});
        return version;
    })[0];
}

function track(page) {
    const meter = createPerformanceMeasurement();
    let requests = 0;
    const count = req => {
        if (!req.url().startsWith('https://')) return;
        requests++;
        if (new URL(req.url()).pathname.startsWith('/api/'))
            meter.request(req.url(), {method:req.method(),body:req.postData()});
    };
    page.on('request',count);
    return completed => {
        page.off('request',count);
        const sample = meter.stop(completed);
        return {...sample,durationMs:Math.ceil(sample.durationMs),httpApiRequests:sample.httpRequests,httpRequests:requests};
    };
}

// Measure existing history independently of input readiness. Empty sessions have no history mark.
function observeHistory() {
    const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting && entry.target.isConnected)) return;
        performance.mark('nestos:history-visible');
        observer.disconnect();
        changes.disconnect();
        cancelAnimationFrame(frame);
    });
    const seen = new WeakSet();
    let frame = 0;
    function scan() {
        frame = 0;
        for (const message of document.querySelectorAll('.session-editor-mount .llm-chat__history [data-message-id]')) {
            if (seen.has(message)) continue;
            seen.add(message);
            observer.observe(message);
        }

    }
    const changes = new MutationObserver(() => {frame ||= requestAnimationFrame(scan);});
    changes.observe(document, {childList:true, subtree:true});
}

function browserTiming() {
    const nav = performance.getEntriesByType('navigation')[0];
    const marks = Object.fromEntries(['entry','bootstrap-received','data-ready','history-visible','editor-ready'].map(name=>
        [name,Math.round(performance.getEntriesByName('nestos:'+name)[0]?.startTime)||null]));
    const resources = performance.getEntriesByType('resource');
    const assets = resources.filter(r=>r.name.startsWith(location.origin+'/assets/'));
    const api = resources.find(r=>r.name === location.origin+'/api/application');
    const bootstrap = api && {startMs:Math.round(api.startTime), firstByteMs:Math.round(api.responseStart),
        endMs:Math.round(api.responseEnd), bytes:api.transferSize, decodedBytes:api.decodedBodySize,
        serverMs: Object.fromEntries(api.serverTiming.filter(t=>['view','bootstrap','open','encode','pack'].includes(t.name)).map(t=>[t.name,t.duration]))};
    const ready = performance.getEntriesByName('nestos:editor-ready')[0];
    const readyAt = ready && performance.timeOrigin + ready.startTime;
    const assetBytes = assets.reduce((sum,r)=>sum+r.transferSize,0);
    const file = r=>new URL(r.name).pathname.match(/^\/assets\/([\w.-]+)-[\w-]{8}\.(?:js|css|woff2)$/)?.[1]??'other';
    const largestAssets = assets.filter(r=>r.transferSize>0).sort((a,b)=>b.transferSize-a.transferSize).slice(0,8)
        .map(r=>({file:file(r),bytes:r.transferSize}));
    const lastAssetMs = Math.round(Math.max(0,...assets.map(r=>r.responseEnd)));
    const windows = assets.filter(r=>/^(session-editor|hosted-application|reader-|session-submission|mdxeditor|live-connection|ocr-session|voice-|image-chat-view)/.test(file(r)))
        .map(r=>({file:file(r),kind:r.name.endsWith('.css')?'style':'script',startMs:Math.round(r.startTime),endMs:Math.round(r.responseEnd)}));
    const lastScript = assets.filter(r=>r.name.endsWith('.js')).sort((a,b)=>b.responseEnd-a.responseEnd)[0];
    const network = {connectMs:Math.round(nav.connectEnd-nav.connectStart),waitMs:Math.round(nav.responseStart-nav.requestStart)};
    return {network,documentBytes:nav.transferSize,bootstrap,windows,lastScript:lastScript&&{file:file(lastScript),endMs:Math.round(lastScript.responseEnd)},documentFirstByteMs:Math.round(nav.responseStart),domMs:Math.round(nav.domContentLoadedEventEnd),
        marks,readyAt,assetBytes,largestAssets,lastAssetMs,protocol:nav.nextHopProtocol,resources:performance.getEntriesByType('resource').length};
}

async function measure(page,origin,path,version,state,cdp) {
    const requests = sessionStartupRequests();
    cdp.on('Network.requestWillBeSent', requests.observe);
    const stop = track(page);
    let completed = false, code = 'PAGE_NOT_READY';
    try {
        if (state==='warm') await page.reload({waitUntil:'commit'}); else await page.goto(origin+'/#/workbench/root/session/'+session+'?branch=main',{waitUntil:'commit'});
        const input = page.locator('.session-editor-mount textarea.llm-chat__input:visible');
        await input.click({trial:true});
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
        completed = new URL(page.url()).hash.split('?')[0] === '#/workbench/root/session/'+session && await input.isEditable();
    } catch (error) {code = error.name === 'TimeoutError' ? 'PAGE_TIMEOUT' : 'NAVIGATION_FAILED';}
    const sample = stop(completed);
    const {readyAt, ...timing} = await page.evaluate(browserTiming).catch(()=>({}));
    if (completed) await page.waitForTimeout(1000);
    cdp.off('Network.requestWillBeSent', requests.observe);
    const beforeReady = requests.summary(readyAt), firstSecond = requests.summary(readyAt + 1000);
    const {passed, failures} = assessSessionStartup(sample, beforeReady, state);
    log({stage:'editor',path,version,state,load:loadavg()[0],...sample,beforeReady,firstSecond,...timing,passed,failures,...(!completed&&{code})});
    if (!passed) process.exitCode = 1;
    return completed;
}

async function probe(browser,origin,path,network) {
    const start = performance.now();
    let stage = 'health';
    try {
        const version = health(origin,path);
        stage = 'editor';
        const page = await browser.newPage({clientCertificates:[{origin,certPath,keyPath}],ignoreHTTPSErrors:origin===local});
        try {
            const cdp = await page.context().newCDPSession(page);
            await cdp.send('Network.enable');
            if (network) {
                await cdp.send('Network.emulateNetworkConditions', {offline:false, ...network});
            }
            await page.addInitScript(observeHistory);
            if (await measure(page,origin,path,version,'cold',cdp))
                await measure(page,origin,path,version,'warm',cdp);
        } finally {await page.close();}
    } catch (error) {
        log({stage,path,result:'failure',durationMs:round(performance.now()-start),code:error.status?'CURL_'+error.status:'PROBE_FAILED'});
        process.exitCode = 1;
    }
}

function publicRoute() {
    const nic = process.env.NESTOS_PERF_INTERFACE, ip = process.env.NESTOS_PERF_IPV6;
    if (!nic && !ip) return;
    const start = performance.now();
    try {
        if (!isIPv6(ip ?? '') || !/^[23]/.test(ip) || !/^[a-zA-Z0-9_.-]{1,15}$/.test(nic ?? ''))
            throw Error('ROUTE_INVALID');
        health(domain,'public-ipv6',['--noproxy','*','--interface','if!'+nic,'--resolve','ai.wsue.top:443:['+ip+']']);
    } catch (error) {
        const code = error.status ? 'CURL_'+error.status : error.message==='ROUTE_INVALID'?'ROUTE_INVALID':'PUBLIC_ROUTE_FAILED';
        log({stage:'health',path:'public-ipv6',result:'failure',code,durationMs:round(performance.now()-start)});
        process.exitCode = 1;
    }
}

async function run() {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session??'')) throw Error('SESSION_REQUIRED');
    const browser = await chromium.launch({executablePath:process.env.NESTOS_CHROMIUM_EXECUTABLE??'/usr/bin/google-chrome'});
    try {
        log({stage:'start',browser:browser.version(),load:loadavg()[0]});
        if (process.env.NESTOS_PERF_EXTERNAL !== '1') {
            await probe(browser,local,'loopback');
            await probe(browser,local,'simulated-wan',{latency:100,downloadThroughput:625_000,uploadThroughput:250_000});
        }
        await probe(browser,domain,process.env.NESTOS_PERF_EXTERNAL==='1'?'external-domain':'host-domain');
        publicRoute();
    } finally {await browser.close();}
}
run().catch(error=>{log({stage:'startup',result:'failure',code:error.message==='SESSION_REQUIRED'?error.message:'BROWSER_FAILED'});process.exitCode=1;});
