import {t} from '@nestos/common';
import {transcript} from '@nestos/ocr';
import type {Draft,Sheet} from './draft';

type Role='question'|'answer'|'attempt';
const figureLine=/^!\[[^\n\]]*\]\(@asset\/[^\n)]+\)$/;
const caption=/^\s*[（(]?\s*第\s*(\d{1,3})\s*题\s*[）)]?\s*$/;
const choices=/(?:^|\n)\s*A[.．、][\s\S]*?B[.．、][\s\S]*?C[.．、][\s\S]*?D[.．、]/;
const exam=/[一二三四五六七八九十]+\s*[.．、]\s*(?:选择|填空|解答|判断|计算)题/;

export function paperRole(name:string,sheets:Sheet[]):'answer'|'question'{
    if(!/答案|参考解答|answer\b/i.test(name))return 'question';
    if(sheets.some(s=>choices.test(s.content)||exam.test(s.content)&&/小题|每题/.test(s.content)))return 'question';
    return 'answer';
}
export function sourceLink({name,page}:Pick<Sheet,'name'|'page'>){
    const pdf=/\.pdf$/i.test(name),safe=encodeURIComponent(name).replaceAll('(','%28').replaceAll(')','%29');
    const label=name.replace(/[\[\]\\\r\n]/g,'')+(pdf?' · '+t('convert.page',{index:page}):'');
    return '['+label+'](./'+safe+(pdf?'#page='+page:'')+')';
}

/** Only an explicit handwriting label may divert a numbered line into the attempt. */
export function lineRoles(sheet:Sheet){
    const roles=new Map<number,'uncertain'|'handwriting'|'caption'>();
    let cursor=0,line=0,figure=false;
    for(const b of sheet.blocks??[]){
        if(b.kind==='figure')continue;
        const text=transcript(b.text),at=sheet.content.indexOf(text,cursor);
        if(at<0)continue;
        line+=sheet.content.slice(cursor,at).split('\n').length-1;
        const n=text.split('\n').length;
        if(b.kind!=='printed')for(let i=0;i<n;i++)roles.set(line+i,b.kind);
        line+=n-1;cursor=at+text.length;
    }
    for(const i of sheet.handLines??[])roles.set(i,'handwriting');
    sheet.content.split(/\r?\n/).forEach((text,i)=>{
        if(!text.trim())return;
        if(figure&&caption.test(text))roles.set(i,'caption');
        figure=figureLine.test(text.trim());
    });
    return roles;
}

/** Suggest only gaps bounded by two adjacent pages. Keep an explicit warning on the suggestion. */
export function guessNumber(previous:Draft|undefined,rows:Draft[],role:Role){
    const [first,second]=rows;
    if(!previous?.number||!first||!second||previous.page+1!==first.page)return;
    const n=Number(previous.number)+1;
    if(n<2||Number(second.number)!==n+1||first.number===String(n))return;
    const suffix=first.number&&String(n).endsWith(first.number);
    if(!suffix&&(first.number||!choices.test(first[role])))return;
    first.number=String(n);first.inferred=true;
}

/** A diagram labelled for a different question may appear above its stem. */
export function attachFigures(rows:Draft[],role:Role){
    const pattern=/^(!\[[^\n\]]*\]\(@asset\/[^\n)]+\)\s*[（(]?\s*第\s*(\d{1,3})\s*题\s*[）)]?)[ \t]*$/gm;
    for(const row of rows){
        row[role]=row[role].replace(pattern,(all,figure:string,num:string)=>{
            const matches=rows.filter(d=>d.number===num);
            const target=matches[0];
            if(matches.length!==1||!target||target===row)return all;
            target[role]+='\n\n'+figure;
            return '';
        }).trim();
    }
}

/** Page references are local Markdown links. Importing them never reads a linked file. */
const pageEnd=/^\[[^\n\]]+\]\(\.\/([^\s/()]+\.pdf)#page=([1-9]\d{0,5}) "nestos-ocr(-failed)?"\)[ \t]*$/gmi;
const hand='> [!handwriting]';

function encodeHandwriting(sheet:Sheet){
    const roles=lineRoles(sheet);
    return sheet.content.split('\n').map((s,i)=>{
        if(roles.get(i)!=='handwriting')return s;
        return (roles.get(i-1)==='handwriting'?'':hand+'\n')+'> '+s;
    }).join('\n');
}
export function paperMarkdown(sheets:Sheet[]){
    return sheets.map(s=>{
        const link=sourceLink(s).slice(0,-1)+' "nestos-ocr'+(s.failed?'-failed':'')+'")';
        return encodeHandwriting(s)+'\n\n'+link;
    }).join('\n\n');
}
function decodeSheet(name:string,page:number,body:string,failed:boolean):Sheet{
    const handLines:number[]=[],lines:string[]=[];
    let handwriting=false;
    for(const line of body.trim().split(/\r?\n/)){
        if(line===hand){handwriting=true;continue;}
        if(handwriting&&line.startsWith('> ')){
            handLines.push(lines.length);
            lines.push(line.slice(2));
        }else{
            handwriting=false;lines.push(line);
        }
    }
    return {page,name,content:lines.join('\n'),failed,handLines,unclassified:true};
}
export function readPaper(name:string,body:string):Sheet[]{
    const fallback=[{page:1,name,content:body}],sheets:Sheet[]=[];
    let start=0;
    for(const match of body.matchAll(pageEnd)){
        let file;
        try{file=decodeURIComponent(match[1]!);}catch{return fallback;}
        const page=Number(match[2]);
        if(/[\\/\x00-\x1f]/.test(file)||page<=(sheets.at(-1)?.page??0))return fallback;
        if(sheets.length&&file!==sheets[0]!.name)return fallback;
        sheets.push(decodeSheet(file,page,body.slice(start,match.index),!!match[3]));
        start=match.index!+match[0].length;
    }
    return sheets.length&&!body.slice(start).trim()?sheets:fallback;
}

export function missingFigure(row:Draft){
    if(row.plain)return false;
    const text=row.question;
    return !/!\[[^\]]*\]\(/.test(text)&&(/如图|图中|下图|图所示|见图|统计图|条形图/.test(text)
        ||(/统计/.test(text)&&/根据以上信息|根据上述信息|根据以上数据/.test(text)&&/\|.*\|/.test(text)));
}
