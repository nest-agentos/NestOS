import {randomUUID} from '@nestos/common';
import {emptyCard,studyFields,writeCard,type CardContent,type StudyField} from '@nestos/mdxeditor';
import {type Block} from '@nestos/ocr';
import {attachFigures,guessNumber,lineRoles,sourceLink} from './paper';

export interface Sheet {name:string;page:number;content:string;blocks?:readonly Block[];failed?:boolean;unclassified?:boolean;handLines?:number[]}
export interface Draft extends CardContent {original?:string;failed?:boolean;selected:boolean;flag:boolean;page:number;uncertain:boolean;inferred?:boolean;plain?:boolean}
type Role='question'|'answer'|'attempt';
const marker=/^\s*(?:(?:#{1,6}\s+(?:\*\*)?(?:第\s*)?(\d{1,3})(?:\s*题|[、．:：)]|\.(?!\d)))|(?:(?:\*\*)?(?:第\s*)?(\d{1,3})(?:\s*题|[、．:：)]|\.(?!\d)|(?=\s|\*\*|$))))\s*(?:\*\*)?\s*/;
const labels=/^\s*(?:#{1,6}\s*)?(?:\*\*)?[【\[]?(答案|正确答案|解析|解答(?!题)|分析|我的作答|提示|错因)[】\]]?[:：]?\s*(?:\*\*)?\s*/;
const sections:Record<string,StudyField>={答案:'answer',正确答案:'answer',解析:'explanation',解答:'explanation',分析:'explanation',我的作答:'attempt',提示:'hint',错因:'cause'};
export function fresh(sheet:Sheet,number:string):Draft{
    return {...emptyCard(randomUUID(),number),pending:false,selected:false,failed:sheet.failed,flag:false,uncertain:false,page:sheet.page,
        source:sourceLink(sheet)};
}
function append(d:Draft,key:StudyField,text:string){
    d[key]+=(d[key]?'\n':'')+text;
    if(/[✗✘❌×]\s*$|错题|扣\s*\d+\s*分/.test(text))d.flag=true;
}
function parseSheet(sheet:Sheet,role:Role) {
    if(sheet.failed)return [{...fresh(sheet,''),question:sheet.content,original:sheet.content}];
    const roles=lineRoles(sheet),drafts:Draft[]=[];
    let d=fresh(sheet,''),field:StudyField=role,code=false;
    const lines=sheet.content.split(/\r?\n/);
    let from=0;
    const finish=(end:number)=>{
        d.original=lines.slice(from,end).join('\n');from=end;
        if(d.number||hasText(d))drafts.push(d);
    };
    lines.forEach((line,i)=>{
        const kind=roles.get(i);
        if(kind==='handwriting'){d.uncertain=true;append(d,'attempt',line);return;}
        if(/^\s*(?:```|~~~)/.test(line))code=!code;
        const head=!code&&kind!=='caption'&&marker.exec(line);
        if(head){
            finish(i);
            d=fresh(sheet,head[1]??head[2]!);field=role;line=line.slice(head[0].length);
        }
        if(kind==='uncertain'||sheet.unclassified)d.uncertain=true;
        const label=!code&&kind!=='caption'&&labels.exec(line);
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
        if(/\.pdf$/i.test(sheet.name))guessNumber(rows.at(-1),parts,role);
        attachFigures(parts,role);
        rows.push(...parts);
    }
    return rows;
}
export function mergeRows(a:Draft,b:Draft) {
    for(const key of studyFields)if(b[key]&&b[key]!==a[key])append(a,key,b[key]);
    a.original=[a.original,b.original].filter(Boolean).join('\n\n');a.failed ||= b.failed;
    a.uncertain ||= b.uncertain;a.flag ||= b.flag;
}
export function splitRow(row:Draft,offset?:number) {
    const text=row.question;
    const positions=offset===undefined ? Array.from(text.matchAll(/(?:^|\s)[（(]\d+[)）]/g),m=>m.index!) : [0,offset];
    if(positions.length<2||positions[1]!<=0||positions.at(-1)!>=text.length)return [];
    const common=text.slice(0,positions[0]).trim();
    return positions.map((start,i)=>{
        const question=[common,text.slice(start,positions[i+1]).trim()].filter(Boolean).join('\n\n');
        const next={...row,question,id:i?randomUUID():row.id,number:row.number+'('+(i+1)+')',pending:false};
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
        count++;
    }
    return count;
}
export function serialize(row:Draft,cloze:boolean) {
    if(!row.question.trim())throw new Error('OCR_CARD_BLANK');
    if(row.plain)return row.question.trim();
    if(!cloze)return writeCard(row);
    if(row.pending||!row.answer.trim()||/--|\n|!\[|[<>]/.test(row.answer))throw new Error('OCR_CARD_CLOZE');
    const lines=row.question.trim().split('\n');
    const tail=lines.pop()??'';
    return '### '+row.number+'\n\n'+[...lines,tail+' --['+row.id+']'+row.answer+'--'].join('\n');
}

export function numbering(rows:Draft[]){
    const numbers=rows.filter(row=>!row.plain).map(row=>Number(row.number)).filter(n=>Number.isInteger(n)&&n>0&&n<1000);
    const repeated=new Set(numbers.filter((n,i)=>numbers.indexOf(n)!==i));
    const missing:number[]=[];
    for(let n=Math.min(...numbers);n<Math.max(...numbers)&&missing.length<15;n++)if(!numbers.includes(n))missing.push(n);
    return {repeated,missing};
}
