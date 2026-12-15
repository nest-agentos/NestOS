import {t} from '@nestos/common';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import type {MessagePart} from '@nestos/llm-ui';

const phases=['pending','reading','analyzing','completed','failed','unknown','cancelled'] as const;
type Phase=typeof phases[number];
interface Group {index:number;offset:number;count:number;state:Phase;childSessionId?:string}

function groupLine(row:Group) {
    if(![row.index,row.offset,row.count].every(Number.isSafeInteger)||!phases.includes(row.state))throw Error('Invalid batch row');
    const title=t('superadmin.batch.child',{index:row.index+1,start:row.offset+1,end:row.offset+row.count});
    const link=row.childSessionId&&/^[a-zA-Z0-9_-]{1,100}$/.test(row.childSessionId)
        ? '['+title+']('+workbenchHash(row.childSessionId,SUPERADMIN_PROJECT_ID)+')' : title;
    return '- '+link+' · '+t(`superadmin.batch.${row.state}`);
}
/** Only render verified structural fields. Model summaries stay in the tool details. */
export function batchPart(output?:string):MessagePart|undefined {
    if(!output)return;
    try {
        const {tool,batchId,completed,total,failed,unknown,cancelled,truncated=0,groups}=JSON.parse(output);
        if(tool!=='session_batch'||!/^sb-[a-f0-9]{32}$/.test(batchId)||!Array.isArray(groups)||groups.length>10)return;
        if(![completed,total,failed,unknown,cancelled,truncated].every(Number.isSafeInteger))return;
        const summary=t('superadmin.batch.summary',{completed,total,failed,unknown,cancelled,truncated});
        return {id:'batch-'+batchId,kind:'markdown',text:'**'+summary+'**\n\n'+groups.map(groupLine).join('\n')};
    } catch {return;}
}
