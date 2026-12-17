import {randomUUID} from 'node:crypto';
import {loadavg} from 'node:os';
import {chromium} from 'playwright-core';
import {assessPerformance, createPerformanceMeasurement} from '../performance-budget.mjs';

const pages = ['workbench','kanban','notes','calendar','twin','entertainment','toolbox','settings','settings/audit','private','emails','start'];
const local = 'https://127.0.0.1:2000';
const origin = process.env.NESTOS_PERF_NAV_DOMAIN === '1' ? 'https://ai.wsue.top' : local;
const operationId = randomUUID();
const log = data => console.log(JSON.stringify({operation:'navigation.performance',operationId,origin,...data}));
const options = {viewport:{width:1440,height:900},ignoreHTTPSErrors:origin===local,
    clientCertificates:[{origin,certPath:'priv/cert/client.crt',keyPath:'priv/cert/client.key'}]};

function target(name) {
    if (name === 'start') return 'app-start-page';
    const slug = {workbench:'llm',emails:'email'}[name] ?? name.split('/')[0];
    return slug + '-workspace';
}

function record(request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/')) return {};
    const meter = createPerformanceMeasurement();
    meter.request(request.url,{method:request.method,body:request.postData});
    const {apiCalls,unknownRequests} = meter.stop(true);
    const page = path.startsWith('/api/v1/bus/pages/');
    let bootstrap = false;
    if (path === '/api/application' && request.method === 'POST') {
        try {bootstrap = JSON.parse(request.postData).kind === 'bootstrap';} catch { /* Counted by the meter. */ }
    }
    return {apiCalls,unknownRequests,opening:page||bootstrap};
}

async function instrument(browser) {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(30000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const main = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    const rows = [];
    let loader, documentId, htmlStatus;
    cdp.on('Network.requestWillBeSent', event => {
        if (!event.request.url.startsWith(origin+'/')) return;
        const child = event.frameId !== main;
        if (!child && event.type === 'Document') {
            loader = event.loaderId;
            documentId = event.requestId;
            htmlStatus = undefined;
        }
        rows.push({...record(event.request),time:event.wallTime*1000,loader:event.loaderId,child});
    });
    cdp.on('Network.responseReceivedExtraInfo', event => {
        if (event.requestId === documentId) htmlStatus = event.statusCode;
    });
    return {page, status:()=>htmlStatus, reset:()=>{rows.length=0;}, summary:(start,end)=>{
        const items = rows.filter(row=>row.time>=start && row.time<=end && (row.child || row.loader===loader));
        const sum = key => items.reduce((n,row)=>n+(row[key]??0),0);
        return {httpRequests:items.length,apiHttp:items.filter(row=>row.apiCalls!==undefined).length,
            apiCalls:sum('apiCalls'),unknownRequests:sum('unknownRequests'),opening:items.filter(row=>row.opening).length};
    }};
}

async function open(page, name, state) {
    if (state === 'cold') return page.goto(origin+'/#/'+name,{waitUntil:'commit'});
    if (state === 'warm') return page.reload({waitUntil:'commit'});
    const resource = name==='settings/audit' ? '[data-resource="audit"]' : ':not([data-resource])';
    return page.locator('.app-nav-btn[data-target="'+target(name)+'"]'+resource+':visible').first().click();
}

async function waitForAudit(page) {
    const root = page.locator('#settings-workspace');
    const extension = root.locator('iframe[src*="/page/audit"]');
    await extension.or(root.locator('.host-audit__filters')).first().waitFor();
    if (await extension.isVisible()) {
        await extension.contentFrame().locator('.codemcp-audit > section > button').first().waitFor();
    } else {
        await root.locator('.host-audit__table table').first().waitFor();
    }
}

async function readiness(page, name, before) {
    await page.waitForFunction(({doc,count}) => performance.getEntriesByName('nestos:editor-ready').length >
        (performance.timeOrigin === doc ? count : 0), before);
    if (name === 'settings/audit') await waitForAudit(page);
    return page.evaluate(async ({id,doc,count,audit}) => {
        const start = performance.timeOrigin;
        const editorAt = start + performance.getEntriesByName('nestos:editor-ready')[start===doc ? count : 0].startTime;
        const readyAt = audit ? start + performance.now() : editorAt;
        await new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const view = document.getElementById(id);
        const completed = !!view?.classList.contains('active') && !!view.getClientRects().length
            && !view.querySelector('.workspace-status--error,[data-workspace-opening]');
        const paintAt = start + performance.now();
        let network;
        if (start !== doc) {
            const nav = performance.getEntriesByType('navigation')[0];
            const api = performance.getEntriesByType('resource').find(entry => {
                const path = new URL(entry.name, location.href).pathname;
                return path === '/api/application' || path.startsWith('/api/v1/bus/pages/');
            });
            network = {htmlFirstByteMs:Math.round(nav.responseStart),htmlConnectMs:Math.round(nav.connectEnd-nav.connectStart),
                htmlWaitMs:Math.round(nav.responseStart-nav.requestStart),htmlBytes:nav.transferSize,apiStartMs:Math.round(api?.startTime) || null,
                apiEndMs:Math.round(api?.responseEnd) || null,apiBytes:api?.transferSize};
        }
        return {readyAt,editorAt,completed,paintAt,network,newDocument:start!==doc};
    }, {...before,id:target(name),audit:name==='settings/audit'});
}

async function measure(probe, name, state) {
    const {page,reset,summary} = probe;
    const before = await page.evaluate(()=>({doc:performance.timeOrigin,start:performance.timeOrigin+performance.now(),
        count:performance.getEntriesByName('nestos:editor-ready').length}));
    reset();
    try {
        await open(page,name,state);
        const {readyAt,editorAt,paintAt,completed,newDocument,network} = await readiness(page,name,before);
        if (network) network.htmlStatus = probe.status();
        await page.waitForTimeout(1000);
        const beforeReady = summary(before.start,readyAt);
        const sample = {...summary(before.start,paintAt),completed,durationMs:Math.ceil(paintAt-before.start)};
        const {failures} = assessPerformance(sample);
        if (beforeReady.apiCalls > 1 || beforeReady.apiHttp > 1 || beforeReady.unknownRequests ||
            (newDocument && (beforeReady.opening!==1 || beforeReady.apiCalls!==1))) failures.push({code:'NAVIGATION_CALL_COUNT_INVALID'});
        if (state==='warm' && sample.durationMs>=1000) failures.push({code:'WARM_START_BUDGET_EXCEEDED'});
        log({name,state,newDocument,network,load:loadavg()[0],editorMs:Math.ceil(editorAt-before.start),readyMs:Math.ceil(readyAt-before.start),beforeReady,...sample,
            firstSecond:summary(before.start,readyAt+1000),failures});
        if (failures.length) process.exitCode=1;
        return completed;
    } catch (error) {
        log({name,state,completed:false,code:error.name==='TimeoutError'?'NAVIGATION_TIMEOUT':'NAVIGATION_FAILED'});
        process.exitCode=1;
        return false;
    }
}

async function run(browser) {
    const selected = process.env.NESTOS_PERF_NAV_PAGES?.split(',') ?? pages;
    if (selected.some(name=>!pages.includes(name))) throw Error('INVALID_PAGE');
    const context = await browser.newContext(options);
    try {
        const {version,ready} = await (await context.request.get(origin+'/api/health')).json();
        if (!version || !ready) throw Error('NOT_READY');
        log({stage:'start',version,browser:browser.version(),load:loadavg()[0]});
    } finally {await context.close();}
    for (const name of selected) {
        const probe = await instrument(browser);
        try {if (await measure(probe,name,'cold')) await measure(probe,name,'warm');}
        finally {await probe.page.close();}
    }
    const probe = await instrument(browser);
    try {
        if (!await measure(probe,'workbench','cold')) return;
        for (const name of selected.filter(name=>!['workbench','start'].includes(name))) await measure(probe,name,'nav');
    } finally {await probe.page.close();}
}

const browser = await chromium.launch({executablePath:process.env.NESTOS_CHROMIUM_EXECUTABLE??'/usr/bin/google-chrome'});
try {await run(browser);} catch {log({stage:'run',code:'NAVIGATION_PROBE_FAILED'});process.exitCode=1;}
finally {await browser.close();}
