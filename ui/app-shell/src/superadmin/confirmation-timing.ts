import type {ClientDiagnostic} from '@nestos/app-contracts/services';
import type {SuperadminChangeEvent} from '@nestos/app-contracts/superadmin';

export type ReportDelivery = (value: ClientDiagnostic) => Promise<void> | void;
const elapsed = (start:number) => Math.max(0,Math.round(performance.now()-start));

/** Local durations use the monotonic clock. Wall timestamps are for correlation only. */
export function confirmationTiming(event:SuperadminChangeEvent,sessionId:string|null,report?:ReportDelivery) {
    const {operationId,publishedAt}=event;
    if (!operationId || !sessionId || !publishedAt || !report) return;
    const start=performance.now(),receivedAt=Date.now();
    let queueMs=0,readMs=0,renderMs=0;
    const finish=(code:string,frameMs:number)=>{
        const diagnostic:ClientDiagnostic={operation:'confirmation.delivery',operationId,sessionId,stage:'paint',
            result:code==='CONFIRMATION_READ_FAILED'?'failure':'success',code,durationMs:elapsed(start),
            confirmation:{receivedAt,publishedAt,queueMs,readMs,renderMs,frameMs}};
        try {void Promise.resolve(report(diagnostic)).catch(()=>{});} catch { /* Best effort only. */ }
    };
    return {
        reading:()=>{queueMs=elapsed(start);},
        failed:()=>{readMs=elapsed(start)-queueMs;finish('CONFIRMATION_READ_FAILED',0);},
        rendering:()=>{readMs=elapsed(start)-queueMs;},
        rendered:(inline:boolean)=>{
            renderMs=elapsed(start)-queueMs-readMs;
            const end=performance.now();
            requestAnimationFrame(()=>requestAnimationFrame(()=>finish(inline?'CONFIRMATION_INLINE':'CONFIRMATION_QUERY',elapsed(end))));
        },
    };
}
