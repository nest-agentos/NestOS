import {t} from '@nestos/common';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import type {MessagePart} from '@nestos/llm-ui';

const phases=['pending','reading','analyzing','completed','failed','unknown','cancelled'] as const;
type Phase=typeof phases[number];
interface Group {
    index:number;offset:number;count:number;state:Phase;childSessionId?:string;
    startedAt?:number;updatedAt?:number;summary?:string;source?:string;trust?:string;
}
interface Timing {startTime?:number;endTime?:number;name?:unknown}

// Only the host-built child route is interactive. Model text stays inside an inline code span.
function excerpt(value:unknown) {
    if(typeof value!=='string')return '';
    const clean=value.slice(0,500).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069`<>]/gu,' ')
        .replace(/\s+/gu,' ').trim();
    const chars=Array.from(clean);
    return clean ? '`'+chars.slice(0,120).join('')+(chars.length>120?'…':'')+'`' : '';
}

function elapsed(start?:number,end=Date.now()) {
    if(!start||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start)return '';
    return ' · '+t('superadmin.batch.elapsed',{seconds:Math.floor((end-start)/1000)});
}

function groupLine(row:Group,preview:unknown,now:number) {
    if(![row.index,row.offset,row.count].every(Number.isSafeInteger)||!phases.includes(row.state))throw Error('Invalid batch row');
    const title=t('superadmin.batch.range',{index:row.index+1,start:row.offset+1,end:row.offset+row.count});
    const link=row.childSessionId&&/^[a-zA-Z0-9_-]{1,100}$/.test(row.childSessionId)
        ? '['+title+']('+workbenchHash(row.childSessionId,SUPERADMIN_PROJECT_ID)+')' : title;
    const result=row.source==='analysis_child'&&row.trust==='untrusted'?row.summary:preview;
    const note=row.state==='completed'?excerpt(result):'';
    const time=elapsed(row.startedAt,row.updatedAt??now);
    return '- '+link+' · '+t(`superadmin.batch.${row.state}`)+time+(note?'  \n  '+note:'');
}

export function batchPart(output?:string,timing:Timing={}):MessagePart|undefined {
    if(!output)return;
    try {
        const {tool,batchId,completed,total,failed,unknown,cancelled,truncated=0,groups,previews,startedAt,goal}=JSON.parse(output);
        if(tool!=='session_batch'||!/^sb-[a-f0-9]{32}$/.test(batchId)||!Array.isArray(groups)||groups.length>10)return;
        if(![completed,total,failed,unknown,cancelled,truncated].every(Number.isSafeInteger))return;
        const summary=t('superadmin.batch.summary',{completed,total,failed,unknown,cancelled,truncated});
        const now=timing.endTime??Date.now(), task=excerpt(goal??timing.name);
        const header='**'+summary+'**'+elapsed(startedAt??timing.startTime,now);
        const lines=groups.map((row:Group)=>groupLine(row,previews?.[row.index],now));
        const text=[header,task&&t('superadmin.batch.goal',{goal:task}),lines.join('\n')].filter(Boolean).join('\n\n');
        return {id:'batch-'+batchId,kind:'markdown',text};
    } catch {return;}
}
