import {assessPerformance, createPerformanceMeasurement} from './performance-budget.mjs';

/** Compare browser network timestamps with performance.timeOrigin, independent of driver event lag. */
export function sessionStartupRequests() {
    const samples = [];
    let documentId;
    function observe({type, loaderId, request, wallTime}) {
        if (type === 'Document' && !documentId) documentId = loaderId;
        if (!documentId || loaderId !== documentId || !new URL(request.url).pathname.startsWith('/api/')) return;
        const meter = createPerformanceMeasurement();
        meter.request(request.url, {method: request.method, body: request.postData});
        const {apiCalls, unknownRequests} = meter.stop(true);
        const bootstrap = isBootstrap(request);
        samples.push({time: wallTime * 1000, apiCalls, unknownRequests, bootstrap});
    }
    function summary(end) {
        const calls = samples.filter(sample => sample.time <= end);
        const sum = key => calls.reduce((total, call) => total + call[key], 0);
        return {httpApiRequests: calls.length, apiCalls: sum('apiCalls'), unknownRequests: sum('unknownRequests'),
            bootstrapRequests: calls.filter(call => call.bootstrap).length};
    }
    return {observe, summary};
}

function isBootstrap(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/application') return false;
    try {return JSON.parse(request.postData).kind === 'bootstrap';} catch {return false;}
}

export function singleBootstrap(sample) {
    return sample.httpApiRequests === 1 && sample.bootstrapRequests === 1
        && sample.apiCalls === 1 && sample.unknownRequests === 0;
}

export function assessSessionStartup(sample, beforeReady, state) {
    const {failures} = assessPerformance(sample);
    if (!singleBootstrap(beforeReady)) failures.push({code:'SESSION_BOOTSTRAP_COUNT_INVALID'});
    if (state === 'warm' && sample.durationMs >= 1000)
        failures.push({code:'WARM_START_BUDGET_EXCEEDED', actual:sample.durationMs, limitExclusive:1000});
    return {passed: failures.length === 0, failures};
}
