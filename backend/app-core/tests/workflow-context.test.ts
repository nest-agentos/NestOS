import {expect,it} from 'vitest';
import type {BlackboardEntry} from '@nestos/app-contracts/services';
import {compileBoardContext,diffBlackboard,queryBlackboard} from '../src/rooms/context-compiler';

const entry=(entryId:string,kind:BlackboardEntry['kind'],body:string,status:BlackboardEntry['status']='active'):BlackboardEntry=>({
    entryId,kind,body,status,title:entryId,citations:[],provenance:{runId:'r',branchId:'b',nodeId:'n',invocationId:'i',
        attemptSeq:1,authorType:'agent',authorId:'agent',createdAt:'2026-12-07T00:00:00Z'}});

it('retains every mandatory item and evidence index when token pressure folds evidence bodies',()=>{
    const rows=[entry('reference','evidence','x'.repeat(10000)),entry('dispute','evidence','disputed body','disputed'),
        entry('override','human_override','corrected'),entry('question','open_question','unresolved'),
        entry('excluded','claim','wrong','invalidated'),entry('failure','dead_end','do not repeat')];
    const render=(items:BlackboardEntry[],budget:number)=>compileBoardContext(items,budget,text=>text.length);
    const short=render(rows,1200);
    expect(short).toBe(render([...rows].reverse(),1200));
    expect(JSON.parse(short).entries.map((row:BlackboardEntry)=>row.entryId)).toEqual(['override','question','failure','dispute','reference']);
    expect(short).toContain('disputed body');
    expect(short).not.toContain('xxxxx');
    expect(()=>render(rows,12)).toThrow('CONTEXT_BUDGET_EXCEEDED');
    const after=[{...rows[0]!,status:'invalidated' as const},rows[5]!];
    expect(diffBlackboard([rows[0]!],after)).toEqual({added:['failure'],deadEnds:['failure'],modified:['reference'],removed:[],overturned:['reference']});
    expect(queryBlackboard(after.map(item=>({entry:item})),{kind:'search_blackboard',query:'',filters:{}}).map(r=>r.entry.entryId)).toEqual(['failure']);
});
