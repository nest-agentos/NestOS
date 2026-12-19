import {AsyncLocalStorage} from 'node:async_hooks';
import {performance} from 'node:perf_hooks';

type Point={path:string;field:string};
const sessionKeys=['session-roots','session-child-count','moving','recent','navigation','storage'];
const prefixes=[
    ['list-read-version/','epoch'],['board-view/','view'],['board/','head'],['lists/','list'],
    ['decision-index/','decision'],['record-conversation:','links'],['conversation-index/','inbox'],
    ['management-current/','current'],['management-operation-scopes:','owners'],['management-operation-scope:','scope'],
    ['management-integrated:','merged'],['review-cleanup:','cleanup'],['automatic-delivery:','delivery'],
    ['review-operations:','review'],['review-operation:','jobs'],['review-settled/','settled'],['record-attention','attention'],['item/','item'],
    ['record-runs:','runs'],['verification','verify'],['record-','record'],['recurrence','repeat']
];
type Flow={start:number;events:string[];skipped:number};
const flows=new AsyncLocalStorage<Flow>();
export const profileFlow=<T>(run:()=>T)=>flows.run({start:performance.now(),events:[],skipped:0},run);

// Capture only fixed categories for point batches. Neither dynamic keys nor payloads leave the driver.
function family({path,field}:Point){
    if(!field.startsWith('__vfs_seq__:'))return;
    const key=field.slice(12);
    if(path==='/var/lib/sessions/folders.seq')return sessionKeys.find(prefix=>key.startsWith(prefix+'/'))??'folders';
    if(!path.startsWith('/var/lib/kanban/'))return;
    return prefixes.find(([prefix])=>key.startsWith(prefix))?.[1]??'other';
}

export function recordBatch(points:readonly Point[],values:readonly unknown[]){
    const flow=flows.getStore();
    if(!flow)return;
    const groups=new Map<string,{keys:number;bytes:number}>();
    points.forEach((point,i)=>{
        const id=family(point);
        if(!id)return;
        const row=groups.get(id)??{keys:0,bytes:0},value=values[i];
        row.keys++;
        if(typeof value==='string')row.bytes+=Buffer.byteLength(value);
        groups.set(id,row);
    });
    const time=Math.round(performance.now()-flow.start);
    for(const [id,row] of groups){
        if(flow.events.length<80)flow.events.push([time,id,row.keys,row.bytes].join('/'));
        else flow.skipped++;
    }
}
export function flowTiming(){
    const flow=flows.getStore();
    if(flow?.events.length)return `seq-flow;desc="${flow.events.join(' ')} skipped=${flow.skipped}"`;
}
