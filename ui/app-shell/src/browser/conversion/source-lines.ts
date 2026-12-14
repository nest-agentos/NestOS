import {escapeHTML} from '@nestos/common';

interface Token {
    type:string;
    raw:string;
    text?:string;
    tokens?:Token[];
    items?:Token[];
    header?:Cell[];
    rows?:Cell[][];
    line?:number;
}
interface Cell {tokens:Token[]}
interface Parser {parser:{parseInline(tokens:Token[]):string;parse(tokens:Token[]):string}}

function span(line:number,html:string){
    return '<span data-source-line="'+line+'">'+html+'</span>';
}

// Count source lines on the original tokens before Markdown and MathJax replace the text.
function inline(tokens:Token[],line:number) {
    tokens.forEach((token,i)=>{
        if(token.type!=='br'){
            if(token.tokens&&token.raw.includes('\n'))inline(token.tokens,line);
            tokens[i]={type:'review-inline',raw:token.raw,line,tokens:[token]};
        }
        line+=token.raw.split('\n').length-1;
    });
}

function blocks(tokens:Token[],line=0) {
    tokens.forEach((token,i)=>{
        const children=token.tokens;
        if(token.items)blocks(token.items,line);
        else if(token.header){
            token.header.forEach(cell=>inline(cell.tokens,line));
            token.rows?.forEach((row,j)=>row.forEach(cell=>inline(cell.tokens,line+2+j)));
        }else if(token.type==='code'||token.type==='math-display'){
            tokens[i]={type:'review-block',raw:token.raw,line,tokens:[token]};
        }else if(children){
            if(token.type==='list_item'||token.type==='blockquote')blocks(children,line);
            else inline(children,line);
        }
        line+=token.raw.split('\n').length-1;
    });
    return tokens;
}

function renderBlock(this:Parser,wrapped:Token) {
    const token=wrapped.tokens![0]!,line=wrapped.line!;
    if(token.type!=='code')return span(line,this.parser.parse([token]));
    const start=line+Number(/^ {0,3}(?:`{3,}|~{3,})/.test(token.raw));
    const rows=token.text!.split('\n').map((text,i)=>span(start+i,escapeHTML(text)));
    return '<pre><code>'+rows.join('\n')+'</code></pre>';
}

export const sourceLines={
    hooks:{processAllTokens:(tokens:Token[])=>blocks(tokens)},
    extensions:[
        {name:'review-inline',renderer(this:Parser,token:Token){
            return span(token.line!,this.parser.parseInline(token.tokens!));
        }},
        {name:'review-block',renderer:renderBlock},
    ],
};

export function clickedLine(target:Element,root:HTMLElement){
    const line=target.closest<HTMLElement>('[data-source-line]')
        ??target.closest('p,li,td,th,pre,blockquote,h1,h2,h3,h4,h5,h6')?.querySelector<HTMLElement>('[data-source-line]');
    if(!line||!root.contains(line))return;
    return Number(line.dataset.sourceLine);
}

export function focusLine(field:HTMLTextAreaElement,line:number){
    const rows=field.value.split('\n');
    if(!Number.isInteger(line)||line<0||line>=rows.length)return;
    const before=rows.slice(0,line).join('\n'),offset=before.length+Number(line>0);
    field.focus({preventScroll:true});
    field.setSelectionRange(offset,offset);
    // Measure wrapped rows without modifying the value or undo history.
    const copy=field.cloneNode(false) as HTMLTextAreaElement;
    copy.style.cssText='position:absolute;visibility:hidden;pointer-events:none;min-height:0;height:0;resize:none;overflow:hidden';
    copy.style.width=field.clientWidth+'px';
    copy.value=before;
    field.after(copy);
    field.scrollTop=line?Math.max(0,copy.scrollHeight-field.clientHeight/2):0;
    copy.remove();
}
