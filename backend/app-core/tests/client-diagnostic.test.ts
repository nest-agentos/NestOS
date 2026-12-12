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
});
it.each([
    {...diagnostic, scroll}, {...slowScroll, scroll: null}, {...slowScroll, scroll: {steps: 1}},
    {...slowScroll, scroll: {...scroll, data: 'private input'}},
    {...slowScroll, scroll: {...scroll, rpcMs: 'private output'}},
    {...slowScroll, scroll: {...scroll, steps: -1}}, {...slowScroll, scroll: {...scroll, gestures: 1.2}},
    {...slowScroll, scroll: {...scroll, dropped: Infinity}}, {...slowScroll, scroll: {...scroll, maxBatch: NaN}},
    {...slowScroll, scroll: {...scroll, batches: 1_000_001}}, {...slowScroll, scroll: {...scroll, queueMs: 86_400_001}},
])('rejects unsafe or misplaced scroll fields before logging', value => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => reportClientDiagnostic(value as never)).toThrow(expect.objectContaining({code: 'CLIENT_DIAGNOSTIC_INVALID'}));
    expect(warn).not.toHaveBeenCalled();
});
