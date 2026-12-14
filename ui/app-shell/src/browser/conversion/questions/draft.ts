import {randomUUID} from '@nestos/common';
import {emptyCard,studyFields,writeCard,type CardContent,type StudyField} from '@nestos/mdxeditor';
import {transcript,type Block} from '@nestos/ocr';

export interface Sheet {name:string;page:number;content:string;blocks?:readonly Block[];failed?:boolean}
export interface Draft extends CardContent {original?:string;failed?:boolean;selected:boolean;flag:boolean;page:number;uncertain:boolean}
type Role='question'|'answer'|'attempt';
const marker=/^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:第\s*)?(\d{1,3})(?:\s*题|[、．:：)]|\.(?!\d)|(?=\s|\*\*|$))\s*(?:\*\*)?\s*/;
const labels=/^\s*(?:#{1,6}\s*)?(?:\*\*)?[【\[]?(答案|正确答案|解析|解答|分析|我的作答|提示|错因)[】\]]?[:：]?\s*(?:\*\*)?\s*/;
const sections:Record<string,StudyField>={答案:'answer',正确答案:'answer',解析:'explanation',解答:'explanation',分析:'explanation',我的作答:'attempt',提示:'hint',错因:'cause'};
export function fresh(sheet:Sheet,number:string):Draft{
    return {...emptyCard(randomUUID(),number),pending:true,selected:true,failed:sheet.failed,flag:false,uncertain:false,page:sheet.page,
        source:'['+sheet.name.replace(/[\[\]]/g,'')+'](./'+encodeURIComponent(sheet.name)+') · p.'+sheet.page};
}
function markRoles(sheet:Sheet) {
    const roles=new Map<number,number>();
    let cursor=0;
    for(const b of sheet.blocks??[]){
        if(b.kind==='figure')continue;
        const text=transcript(b.text),at=sheet.content.indexOf(text,cursor);
        if(at<0)continue;
        cursor=at+text.length;
        if(b.kind==='printed')continue;
        const line=sheet.content.slice(0,at).split('\n').length-1;
        roles.set(line,text.split('\n').length);
    }
    return roles;
}
function append(d:Draft,key:StudyField,text:string){
    d[key]+=(d[key]?'\n':'')+text;
    if(/[✗✘❌×]\s*$|错题|扣\s*\d+\s*分/.test(text))d.flag=true;
}
function parseSheet(sheet:Sheet,role:Role) {
    if(sheet.failed)return [{...fresh(sheet,''),question:sheet.content,original:sheet.content}];
    const roles=markRoles(sheet),drafts:Draft[]=[];
    let d=fresh(sheet,''),field:StudyField=role,handUntil=0,code=false;
    const lines=sheet.content.split(/\r?\n/);
    let from=0;
    const finish=(end:number)=>{
        d.original=lines.slice(from,end).join('\n');from=end;
        if(d.number||hasText(d))drafts.push(d);
    };
    lines.forEach((line,i)=>{
        if(roles.has(i))handUntil=i+roles.get(i)!;
        if(handUntil>i){d.uncertain=true;append(d,'attempt',line);return;}
        if(/^\s*(?:```|~~~)/.test(line))code=!code;
        const head=!code&&marker.exec(line);
        if(head){
            finish(i);
            d=fresh(sheet,head[1]!);field=role;line=line.slice(head[0].length);
        }
        const label=!code&&labels.exec(line);
        if(label){field=sections[label[1]!]!;line=line.slice(label[0].length);}
        append(d,field,line);
    });
    finish(lines.length);
    for(const row of drafts)for(const k of studyFields)row[k]=row[k].trim();
    return drafts;
}
const hasText=(d:Draft)=>studyFields.some(k=>k!=='source'&&d[k].trim());
export function splitSheets(sheets:Sheet[],role:Role='question'){
    const rows:Draft[]=[];
    for(const sheet of sheets){
        const parts=parseSheet(sheet,role);
        if(parts.length>1&&!parts[0]!.number)parts[0]!.selected=false;
        rows.push(...parts);
    }
    return rows;
}
export function mergeRows(a:Draft,b:Draft) {
    for(const key of studyFields)if(b[key]&&b[key]!==a[key])append(a,key,b[key]);
    a.original=[a.original,b.original].filter(Boolean).join('\n\n');a.failed ||= b.failed;
    a.pending=true;a.uncertain ||= b.uncertain;a.flag ||= b.flag;
}
export function splitRow(row:Draft,offset?:number) {
    const text=row.question;
    const positions=offset===undefined ? Array.from(text.matchAll(/(?:^|\s)[（(]\d+[)）]/g),m=>m.index!) : [0,offset];
    if(positions.length<2||positions[1]!<=0||positions.at(-1)!>=text.length)return [];
    const common=text.slice(0,positions[0]).trim();
    return positions.map((start,i)=>{
        const question=[common,text.slice(start,positions[i+1]).trim()].filter(Boolean).join('\n\n');
        const next={...row,question,id:i?randomUUID():row.id,number:row.number+'('+(i+1)+')',pending:true};
        if(offset!==undefined&&i)next.answer=next.attempt=next.explanation='';
        if(offset===undefined)for(const key of ['attempt','answer','explanation'] as const){
            const pieces=row[key].split(/(?:^|\s)[（(]\d+[)）]/);
            if(pieces.length===positions.length+1)next[key]=[pieces[0],pieces[i+1]].join('\n').trim();
        }
        return next;
    });
}
export function pair(rows:Draft[],other:Draft[],role:Role){
    let count=0;
    for(const row of rows){
        const matches=other.filter(a=>a.number===row.number);
        if(!row.number||row[role]||matches.length!==1||rows.filter(r=>r.number===row.number).length!==1)continue;
        const match=matches[0]!;
        if(!match[role]&&!(role==='answer'&&match.explanation))continue;
        row[role]=match[role];
        if(role==='answer'&&!row.explanation)row.explanation=match.explanation;
        row.pending=true;count++;
    }
    return count;
}
export function serialize(row:Draft,cloze:boolean) {
    if(!row.question.trim())throw new Error('OCR_CARD_BLANK');
    if(!cloze)return writeCard(row);
    if(row.pending||!row.answer.trim()||/--|\n|!\[|[<>]/.test(row.answer))throw new Error('OCR_CARD_CLOZE');
    const lines=row.question.trim().split('\n');
    const tail=lines.pop()??'';
    return '### '+row.number+'\n\n'+[...lines,tail+' --['+row.id+']'+row.answer+'--'].join('\n');
}

export function numbering(rows:Draft[]){
    const numbers=rows.map(row=>Number(row.number)).filter(n=>Number.isInteger(n)&&n>0&&n<1000);
    const repeated=new Set(numbers.filter((n,i)=>numbers.indexOf(n)!==i));
    const missing:number[]=[];
    for(let n=Math.min(...numbers);n<Math.max(...numbers)&&missing.length<15;n++)if(!numbers.includes(n))missing.push(n);
    return {repeated,missing};
}
