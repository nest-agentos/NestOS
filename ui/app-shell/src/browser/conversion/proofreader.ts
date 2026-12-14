import {createModuleLogger,escapeHTML,t} from '@nestos/common';
import {MDxRenderer,MathJaxPlugin} from '@nestos/mdxeditor';
import '@nestos/mdxeditor/style.css';

const log=createModuleLogger('conversion-review');
type Asset=(i:number,name:string)=>Promise<Blob|undefined>;

// Only inert Markdown structure and local figure identifiers enter the preview DOM.
function safePreview({html,options}:{html:string;options:unknown}) {
    const template=document.createElement('template');
    template.innerHTML=html;
    const allowed=/^(P|BR|H[1-6]|B|I|STRONG|EM|DEL|S|HR|UL|OL|LI|CODE|PRE|BLOCKQUOTE|TABLE|THEAD|TBODY|TR|TH|TD|IMG)$/;
    for(const el of Array.from(template.content.querySelectorAll('*'))){
        if(!allowed.test(el.tagName)){el.replaceWith(el.textContent??'');continue;}
        for(const attr of Array.from(el.attributes)){
            if(el.tagName==='IMG'&&['data-figure','alt'].includes(attr.name))continue;
            if(el.tagName==='OL'&&attr.name==='start')continue;
            el.removeAttribute(attr.name);
        }
    }
    return {html:template.innerHTML,options};
}

export class Proofreader {
    readonly panel=document.createElement('section');
    readonly edits=new Map<number,string>();
    private field=document.createElement('textarea');
    private view=document.createElement('div');
    private title=document.createElement('strong');
    private sheets=new Map<number,string>();
    private urls=new Map<string,Promise<string>>();
    private renderer:MDxRenderer;
    private index=1;
    private timer?:number;
    private generation=0;
    private page=0;

    constructor(private signal:AbortSignal,private operationId:string,private asset:Asset,private changed:()=>void) {
        this.renderer=new MDxRenderer({htmlPolicy:'literal',signal}).usePlugin(new MathJaxPlugin());
        this.renderer.usePlugin({name:'conversion:preview',install:context=>{
            context.on('afterRender',safePreview);
        }});
        this.panel.className='document-conversion__review';
        this.panel.hidden=true;
        this.view.className='document-conversion__render';
        this.view.setAttribute('aria-label',t('convert.render'));
        this.field.setAttribute('aria-label',t('convert.preview'));
        this.field.spellcheck=false;
        this.field.oninput=()=>this.input();
        this.panel.append(this.title,this.view,this.field);
        signal.addEventListener('abort',()=>{this.clear();this.renderer.destroy();},{once:true});
    }
    private clear() {
        this.generation++;this.page++;
        window.clearTimeout(this.timer);
        this.renderer.cancelPending();
        for(const url of this.urls.values())void url.then(v=>{if(v)URL.revokeObjectURL(v);});
        this.urls.clear();
        this.view.replaceChildren();
    }
    reset(){
        this.clear();
        this.edits.clear();
        this.sheets=new Map();
        this.panel.hidden=true;
    }
    set locked(value:boolean){this.field.readOnly=value;}
    get content(){return Array.from(this.sheets,([i,text])=>this.edits.get(i)??text).join('\n\n');}
    show(sheets:Map<number,string>){
        this.sheets=sheets;
        this.panel.hidden=false;
        this.select(this.index);
    }
    select(i:number){
        this.index=i;
        if(this.panel.hidden)return;
        this.clear();
        const text=this.edits.get(i)??this.sheets.get(i);
        this.field.hidden=this.view.hidden=text===undefined;
        this.field.value=text??'';
        this.field.scrollTop=this.view.scrollTop=0;
        this.label();
        if(text!==undefined)void this.render();
    }
    private label(){
        const count=this.edits.size;
        this.title.textContent=this.field.hidden?t('convert.omitted'):t('convert.compare',{index:this.index})
            +(count?' · '+t('convert.edited',{count}):'');
    }
    private input() {
        if(this.field.value===this.sheets.get(this.index))this.edits.delete(this.index);
        else this.edits.set(this.index,this.field.value);
        this.label();this.changed();
        window.clearTimeout(this.timer);
        this.timer=window.setTimeout(()=>void this.render(),200);
    }
    private async url(name:string) {
        if(!this.sheets.get(this.index)?.includes('@asset/'+name+')'))return '';
        const cached=this.urls.get(name);
        if(cached)return cached;
        const page=this.page;
        const task=this.asset(this.index,name).then(blob=>blob&&page===this.page?URL.createObjectURL(blob):'').catch(()=>'');
        this.urls.set(name,task);
        return task;
    }
    private async render(){
        const id=++this.generation,started=performance.now(),position=this.view.scrollTop;
        const renderer={
            image:({href,text}:{href:string;text:string})=>{
                const name=/^@asset\/([\w.-]+)$/.exec(href)?.[1];
                return name?'<img data-figure="'+name+'" alt="'+escapeHTML(text)+'">':escapeHTML(text);
            },
            link:({text}:{text:string})=>escapeHTML(text),
        };
        try {
            await this.renderer.render(this.view,this.field.value,{markedOptions:{renderer}});
            if(id!==this.generation)return;
            await Promise.all(Array.from(this.view.querySelectorAll<HTMLImageElement>('img[data-figure]'),async img=>{
                const url=await this.url(img.dataset.figure!);
                if(url&&id===this.generation)img.src=url;
            }));
            if(id===this.generation)this.view.scrollTop=position;
        }catch{
            if(id!==this.generation||this.signal.aborted)return;
            this.view.textContent=t('convert.renderError');
            log.warn('document.review',{operation:'document.review',operationId:this.operationId,stage:'render',
                result:'failure',code:'OCR_PREVIEW_FAILED',durationMs:Math.round(performance.now()-started)});
        }
    }
}
