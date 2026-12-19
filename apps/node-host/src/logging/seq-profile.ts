import {profileFlow,flowTiming} from '../storage/record-flow';
import {profileSql,sqlTiming} from '../storage/profile-sql';
import {AsyncLocalStorage} from 'node:async_hooks';
import {setSeqReadMetricProvider,type SeqReadMetric} from '@nestos/vfs-core';

const aliases=new Map([
    ['/var/lib/kanban/archive.seq','archive'],['/var/lib/kanban/archive-list.seq','archive-list'],
    ['/var/lib/kanban/task-list.seq','task-list'],
    ['/var/lib/kanban/boards.seq','boards'],['/var/lib/kanban/automation.seq','automation'],
    ['/var/lib/kanban/record-runs.seq','runs'],['/var/lib/kanban/automation-board-index.seq','automation-index'],
    ['/var/lib/kanban/work-log.seq','activity'],['/var/lib/events/events.seq','events'],['','multi']
]);
type Row={reads:number;keys:number;bytes:number;ms:number;failures:number};
const scope=new AsyncLocalStorage<Map<string,Row>>();
setSeqReadMetricProvider(()=>scope.getStore()?record:undefined);
function category(path:string){
    if(path.endsWith('/info.seq'))return 'metadata';
    if(path.endsWith('/favorites.seq'))return 'favorites';
    if(path.endsWith('/rooms.seq'))return 'rooms';
    if(path.endsWith('/sessions/folders.seq'))return 'navigation';
    if(path.includes('/kernel/'))return 'kernel';
    if(path.includes('/sessions/'))return 'sessions';
    if(path.includes('/projects/'))return 'projects';
    if(path.includes('/kanban/'))return 'kanban-extra';
    if(path.includes('/etc/'))return 'settings';
    return 'other';
}
function record(sample:SeqReadMetric){
    const rows=scope.getStore();
    if(!rows)return;
    const id=aliases.get(sample.path)??category(sample.path);
    const row=rows.get(id)??{reads:0,keys:0,bytes:0,ms:0,failures:0};
    row.reads++;row.keys+=sample.keys;row.bytes+=sample.bytes;row.ms+=sample.durationMs;
    if(sample.failed)row.failures++;
    rows.set(id,row);
}
export function profileSeqReads<T>(run:()=>T):T{return profileSql(()=>profileFlow(()=>scope.run(new Map(),run)));}
export function seqTiming(){
    const rows=scope.getStore();
    if(!rows)return;
    const seq=[...rows].map(([id,row])=>`seq-${id};dur=${row.ms.toFixed(1)};desc="reads=${row.reads} keys=${row.keys} bytes=${row.bytes} failures=${row.failures}"`).join(', ');
    return [sqlTiming(),seq,flowTiming()].filter(Boolean).join(', ')||undefined;
}
