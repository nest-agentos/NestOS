import {afterEach,expect,it,vi} from 'vitest';
import {reportClientDiagnostic} from '../src/host/client-diagnostic';
afterEach(()=>vi.restoreAllMocks());
const diagnostic={operation:'text.result',operationId:'op',sessionId:'session',stage:'query-wait',code:'TEXT_RESULT_QUERY_TIMEOUT',result:'retrying' as const,durationMs:10000};
it('writes only bounded client metadata to the host runtime log',()=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 reportClientDiagnostic(diagnostic);expect(warn).toHaveBeenCalledWith('[ClientDiagnostic]',expect.objectContaining({...diagnostic,source:'client'}));
});
it.each([{...diagnostic,prompt:'secret'}, {...diagnostic,code:'secret content'}, {...diagnostic,durationMs:Infinity}, {...diagnostic,requestId:'id\nsecret'}])('rejects unsupported fields or invalid metadata before logging',value=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 expect(()=>reportClientDiagnostic(value as never)).toThrow(expect.objectContaining({code:'CLIENT_DIAGNOSTIC_INVALID'}));expect(warn).not.toHaveBeenCalled();
});
it.each([{route:'/private/secret?token=secret'},{rpcMethod:'private message body'},{prompt:'private message body'},{status:0},{requestBytes:Infinity}])('rejects unsafe nested HTTP diagnostic fields',extra=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const http={browserSessionId:'11111111-1111-4111-8111-111111111111',traceId:'1'.repeat(32),spanId:'2'.repeat(16),occurredAt:1,method:'POST',route:'/api/application',...extra};
 expect(()=>reportClientDiagnostic({...diagnostic,http} as never)).toThrow(expect.objectContaining({code:'CLIENT_DIAGNOSTIC_INVALID'}));expect(warn).not.toHaveBeenCalled();
});
const scroll = {gestures: 3, steps: 17, dropped: 0, batches: 5, maxBatch: 4, queueMs: 550, rpcMs: 280, frameMs: 34};
const slowScroll = {operation: 'terminal.scroll', operationId: 'op', stage: 'input', result: 'failure' as const,
    code: 'TERMINAL_SCROLL_SLOW', durationMs: 864, scroll};
it('records a detached scroll summary with bounded counters and durations', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reportClientDiagnostic(slowScroll);
    expect(warn).toHaveBeenCalledWith('[ClientDiagnostic]', expect.objectContaining({...slowScroll, source: 'client'}));
    expect(warn.mock.calls[0]![1].scroll).not.toBe(scroll);
    expect(warn.mock.calls[0]![1].scroll).toStrictEqual(scroll);
});
it('accepts optional counters without logging absent or inherited fields', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const metrics = {...scroll, starts: 3, moves: 12, vertical: 8, cancelled: 0, forwarded: 6,
        untracked: 1, local: 1, pointerMoves: 13, detached: 1, eventMs: 12, historyMs: 86_400_000,
        frames: 10, outputs: 5, truncated: 0, bottom: 4, pending: 1, received: 1_000_000};
    reportClientDiagnostic({...slowScroll, scroll: metrics});
    expect(warn.mock.calls[0]![1].scroll).toStrictEqual(metrics);
    const partial = Object.assign(Object.create({local: 'private input'}), scroll, {received: 2});
    reportClientDiagnostic({...slowScroll, scroll: partial});
    expect(warn.mock.calls[1]![1].scroll).toStrictEqual({...scroll, received: 2});
});
it('never reads getters from a scroll payload or reports their contents', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const get = vi.fn(() => 'private input');
    const invalid = expect.objectContaining({code: 'CLIENT_DIAGNOSTIC_INVALID'});
    expect(() => reportClientDiagnostic(Object.defineProperty({...slowScroll}, 'scroll', {get}))).toThrow(invalid);
    for (const key of ['moves', 'detached', 'steps', 'data', Symbol('secret')]) {
        const payload = Object.defineProperty({...scroll}, key, {get});
        expect(() => reportClientDiagnostic({...slowScroll, scroll: payload})).toThrow(invalid);
    }
    expect(get).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
});
it.each([
    {...diagnostic, scroll}, {...slowScroll, scroll: null}, {...slowScroll, scroll: {steps: 1}},
    {...slowScroll, scroll: {...scroll, data: 'private input'}},
    {...slowScroll, scroll: {...scroll, rpcMs: 'private output'}},
    {...slowScroll, scroll: {...scroll, steps: -1}}, {...slowScroll, scroll: {...scroll, gestures: 1.2}},
    {...slowScroll, scroll: {...scroll, dropped: Infinity}}, {...slowScroll, scroll: {...scroll, maxBatch: NaN}},
    {...slowScroll, scroll: {...scroll, batches: 1_000_001}}, {...slowScroll, scroll: {...scroll, queueMs: 86_400_001}},
    {...slowScroll, scroll: {...scroll, started: 1}}, {...slowScroll, scroll: {...scroll, received: 1_000_001}},
    {...slowScroll, scroll: {...scroll, pointerMoves: Infinity}}, {...slowScroll, scroll: {...scroll, eventMs: 86_400_001}},
    {...slowScroll, scroll: {...scroll, pending: 0.5}}, {...slowScroll, scroll: {...scroll, bottom: -1}},
    {...slowScroll, scroll: {...scroll, historyMs: 'private output'}},
    {...slowScroll, scroll: {...scroll, detached: 1_000_001}},
])('rejects unsafe or misplaced scroll fields before logging', value => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => reportClientDiagnostic(value as never)).toThrow(expect.objectContaining({code: 'CLIENT_DIAGNOSTIC_INVALID'}));
    expect(warn).not.toHaveBeenCalled();
});

it('only accepts bounded confirmation timings without content',()=>{
    const info=vi.spyOn(console,'info').mockImplementation(()=>{});
    const confirmation={receivedAt:1000,publishedAt:999,queueMs:0,readMs:0,renderMs:3,frameMs:25};
    const metric={...diagnostic,operation:'confirmation.delivery',stage:'paint',code:'CONFIRMATION_INLINE',result:'success' as const,confirmation};
    reportClientDiagnostic(metric);
    expect(info).toHaveBeenCalledOnce();
    for(const extra of [{body:'secret'},{readMs:-1},{frameMs:Infinity}]) {
        expect(()=>reportClientDiagnostic({...metric,confirmation:{...confirmation,...extra}})).toThrow();
    }
    expect(()=>reportClientDiagnostic({...metric,operation:'other'})).toThrow();
    expect(info).toHaveBeenCalledOnce();
});
