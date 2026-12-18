import {randomUUID} from 'node:crypto';
import {strict as assert} from 'node:assert';
import {safeCode} from '../../libraries/kanban/src/runtime/diagnostics';
import {board} from './fixture';
import {capture} from './probe';

function percentiles(values:number[]){
    values.sort((a,b)=>a-b);
    return [0.5,0.95,0.99].map(q=>Math.round(values[Math.ceil(values.length*q)-1]*100)/100);
}

export async function load<T>(n:number,stage:string,expected:T,run:()=>Promise<T>){
    assert.deepEqual(await run(),expected);
    for(const concurrency of [1,10,50,100]){
        const elapsed:number[]=[],queue:number[]=[];
        const id={operationId:randomUUID(),boardId:board,n,stage,concurrency,rounds:3};
        const started=performance.now();
        try{
            for(let round=0;round<3;round++){
                const results=await Promise.all(Array.from({length:concurrency},()=>capture(run)));
                for(const {value,metrics,ms} of results){
                    assert.deepEqual(value,expected);
                    elapsed.push(ms);
                    queue.push(metrics.queueMs);
                }
            }
            console.log(JSON.stringify({...id,result:'success',errors:0,ms:percentiles(elapsed),
                queueMs:percentiles(queue),rss:process.memoryUsage().rss,durationMs:Math.round(performance.now()-started)}));
        }catch(error){
            console.error({...id,result:'failure',code:safeCode(error,'LOAD_FAILED'),durationMs:performance.now()-started});
            throw error;
        }
    }
}
