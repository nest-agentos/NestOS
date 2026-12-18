import {t} from '@nestos/common';

type Line={old?:number;next?:number;text:string};
type Hunk={title:string;lines:Line[]};
type Patch={name:string;hunks:Hunk[]};
export function parsePatch(text:string){
    const files:Patch[]=[];
    let file:Patch|undefined,hunk:Hunk|undefined,old=0,next=0;
    const lines=text.split(/\r?\n/);
    for(const [i,line] of lines.entries()){
        if(line.startsWith('diff --git ')){file=undefined;hunk=undefined;continue;}
        if(line.startsWith('+++ ')&&lines[i-1]?.startsWith('--- ')){
            file={name:line.slice(4)==='/dev/null'?lines[i-1]!.slice(4):line.slice(4),hunks:[]};
            files.push(file);hunk=undefined;continue;
        }
        const match=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if(match){
            if(!file){file={name:'…',hunks:[]};files.push(file);}
            old=Number(match[1]);next=Number(match[2]);
            hunk={title:line,lines:[]};file.hunks.push(hunk);
        }else if(hunk&&line.startsWith('-'))hunk.lines.push({old:old++,text:line});
        else if(hunk&&line.startsWith('+'))hunk.lines.push({next:next++,text:line});
        else if(hunk&&line.startsWith(' '))hunk.lines.push({old:old++,next:next++,text:line});
    }
    return files.filter(row=>row.hunks.length);
}

function draw(table:HTMLTableElement,line:Line,split:boolean){
    const row=table.insertRow();
    const number=(value?:number)=>{
        const cell=row.insertCell();cell.className='number';cell.textContent=String(value??'');
    };
    const mode=line.old===undefined?'added':line.next===undefined?'removed':'';
    number(line.old);
    if(split){
        if(line.old!==undefined)row.insertCell().textContent=line.text.slice(1);
        else row.insertCell();
        row.cells[1]!.className=mode==='removed'?mode:'';
    }
    number(line.next);
    const cell=row.insertCell();
    cell.className=split&&mode==='removed'?'':mode;
    cell.textContent=split?(line.next===undefined?'':line.text.slice(1)):line.text;
}

function renderLines(body:HTMLElement,lines:Line[],split:boolean){
    const table=document.createElement('table'),more=document.createElement('button');
    more.type='button';more.textContent=t('kanban.goals.more');
    let start=0;
    const batch=()=>{
        for(const line of lines.slice(start,start+250))draw(table,line,split);
        start+=250;more.hidden=start>=lines.length;
    };
    body.replaceChildren(table,more);more.onclick=batch;batch();
}

export function renderDiff(el:HTMLElement,text:string){
    const files=parsePatch(text);
    const raw=document.createElement('pre');raw.textContent=text;
    if(!files.length){el.replaceChildren(raw);return;}
    const bar=document.createElement('nav'),body=document.createElement('div');
    const file=document.createElement('select'),hunk=document.createElement('select'),mode=document.createElement('select');
    files.forEach(row=>file.add(new Option(row.name)));
    for(const key of ['kanban.goals.inline','kanban.goals.split','kanban.goals.raw'] as const)mode.add(new Option(t(key),key.split('.').pop()));
    const current=()=>files[file.selectedIndex]!.hunks;
    const render=()=>{
        file.disabled=hunk.disabled=mode.value==='raw';
        if(file.disabled)body.replaceChildren(raw);
        else renderLines(body,current()[hunk.selectedIndex]!.lines,mode.value==='split');
    };
    const change=()=>{
        hunk.replaceChildren();
        current().forEach(row=>hunk.add(new Option(row.title)));
        render();
    };
    file.setAttribute('aria-label',t('kanban.goals.artifacts'));
    hunk.setAttribute('aria-label',t('kanban.goals.hunk'));
    mode.setAttribute('aria-label','Diff');
    file.onchange=change;mode.onchange=hunk.onchange=render;
    bar.append(file,hunk,mode);el.replaceChildren(bar,body);change();
}
