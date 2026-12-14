import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {recognitionCode,type DocumentJob,type PageVersion,type PageMethod,type Box} from '@nestos/ocr';
import type {OcrConfigurationControls} from '../../configuration/ocr-controls';
import {ConversionOutput} from './files';
import {Proofreader} from './proofreader';
import {methods} from './page-methods';

type Method=Exclude<PageMethod,'pdf'|'auto'|'manual'|'skip'>;
export interface Replacement {version:PageVersion;edit?:string}
export interface PageOptions {
    job:DocumentJob;page:number;id:string;signal:AbortSignal;ocr:OcrConfigurationControls;
    text:string;edited:boolean;asset(name:string):Promise<Blob|undefined>;
}
const log=createModuleLogger('page-review');
function el<K extends keyof HTMLElementTagNameMap>(tag:K,text=''){
    const node=document.createElement(tag);node.textContent=text;return node;
}
function button(text:string,onclick:()=>void){
    const node=el('button',text);node.type='button';node.onclick=onclick;return node;
}
function label(text:string,control:HTMLElement){
    const node=el('label',text);node.append(control);return node;
}
const choices={ocr:'tryOcr',split:'trySplit',region:'tryRegion',local:'local',original:'tryOriginal'} as const;
const hints={ocr:'pageHint',split:'splitHint',region:'regionHint',local:'privacyLocal',original:'originalHint'} as const;

class Region {
    root=el('div');
    private img=el('img');
    private rect=el('div');
    box?:Box;
    constructor(){
        const root=this.root;
        root.className='redo-region';this.img.draggable=false;this.img.alt=t('convert.original');
        root.append(this.img,this.rect);this.rect.hidden=true;
        let start:number[]|undefined;
        root.onpointerdown=e=>{
            if(!this.img.naturalWidth)return;
            root.setPointerCapture(e.pointerId);
            start=this.point(e);this.box=undefined;this.rect.hidden=true;
        };
        root.onpointermove=e=>{if(start)this.draw(start,this.point(e));};
        root.onpointerup=e=>{if(start)this.draw(start,this.point(e));start=undefined;};
        root.onpointercancel=()=>{start=undefined;this.box=undefined;this.rect.hidden=true;};
    }
    async load({job,page}:PageOptions,signal:AbortSignal){
        if(this.img.src)return;
        const image=await job.options.source.image(page);
        if(signal.aborted||this.img.src)return;
        const url=URL.createObjectURL(image);
        signal.addEventListener('abort',()=>URL.revokeObjectURL(url),{once:true});
        this.img.src=url;
        await this.img.decode();
    }
    private point(event:PointerEvent){
        const r=this.root.getBoundingClientRect(),limit=(x:number)=>Math.min(1000,Math.max(0,Math.round(1000*x)));
        return [limit((event.clientX-r.left)/r.width),limit((event.clientY-r.top)/r.height)];
    }
    private draw(a:number[],b:number[]){
        const l=Math.min(a[0]!,b[0]!),r=Math.max(a[0]!,b[0]!),top=Math.min(a[1]!,b[1]!),bottom=Math.max(a[1]!,b[1]!);
        this.box=r>l+2&&bottom>top+2?[l,top,r,bottom]:undefined;
        this.rect.hidden=!this.box;
        this.rect.style.inset=[top,1000-r,1000-bottom,l].map(n=>n/10+'%').join(' ');
    }
}
class PageRedo {
    private dialog=el('dialog');
    private fields=el('fieldset');
    private method=el('select');
    private service=el('select');
    private mono=el('input');
    private region=new Region();
    private hint=el('p');
    private status=el('output');
    private actions=el('footer');
    private content=el('section');
    private life=new AbortController();
    private comparison?:AbortController;
    private finish!:(value?:Replacement)=>void;
    private active=false;
    private get mode(){return this.method.value as Method;}
    private get paid(){return this.mode!=='local'&&this.mode!=='original';}
    constructor(private options:PageOptions){}
    show(){
        const {page,job,signal}=this.options;
        this.dialog.className='document-conversion page-redo';
        this.dialog.setAttribute('aria-label',t('convert.redo'));
        this.dialog.oncancel=e=>{e.preventDefault();this.close();};
        this.status.setAttribute('role','status');
        this.dialog.append(el('h2',t('convert.redo')+' · '+t('convert.onePage',{page})),this.fields,this.content,this.status,this.actions);
        for(const [key,name] of Object.entries(choices)){
            if(key!=='local'||job.options.source.text)this.method.add(new Option(t(`convert.${name}`),key));
        }
        if(job.failed.get(page)==='OCR_TRUNCATED')this.method.value='split';
        this.mono.type='checkbox';
        this.service.add(new Option(t('convert.current'),''));
        this.fields.append(label(t('convert.pageMethod'),this.method),label(t('convert.connection'),this.service),
            label(t('convert.color'),this.mono),this.hint,this.region.root);
        this.method.onchange=()=>this.configure();
        signal.throwIfAborted();
        signal.addEventListener('abort',()=>this.close(),{once:true,signal:this.life.signal});
        document.body.append(this.dialog);this.dialog.showModal();this.configure();
        void this.connections();
        return new Promise<Replacement|undefined>(resolve=>this.finish=resolve);
    }
    private async connections(){
        const {choices,current}=await methods(this.options.ocr);
        if(!choices.length||this.life.signal.aborted||this.active)return;
        if(current)this.service.replaceChildren();
        for(const c of choices)this.service.add(new Option(c.label,c.id));
        this.service.value=current?.id??'';
    }
    private close(value?:Replacement){
        this.life.abort();this.comparison?.abort();this.dialog.close();this.dialog.remove();this.finish(value);
    }
    private footer(...actions:HTMLButtonElement[]){
        this.actions.replaceChildren(button(t('convert.cancel'),()=>this.close()),...actions);
    }
    private configure(){
        this.comparison?.abort();this.content.replaceChildren();this.status.textContent='';
        this.fields.hidden=false;
        this.mono.parentElement!.hidden=this.service.parentElement!.hidden=!this.paid;
        this.hint.textContent=t(`convert.${hints[this.mode]}`);
        this.region.root.hidden=this.mode!=='region';
        if(this.mode==='region')void this.region.load(this.options,this.life.signal).catch(()=>this.status.textContent=t('convert.pageError'));
        this.footer(button(t(this.paid?'convert.beginPaid':'convert.beginLocal'),()=>void this.run()));
    }
    private async attempt(){
        const {ocr,job,page}=this.options,connection=this.service.value;
        const signal=this.life.signal;
        return job.preview(page,this.mode,signal,{
            region:this.region.box,monochrome:this.paid&&this.mono.checked,
            recognize:async(image,active)=>{
                const target=await ocr.documentService();
                if(!connection&&!await target.ready())throw new Error('OCR_NO_CONNECTION');
                active.throwIfAborted();
                return target.recognize(image,active,'layout',connection||undefined);
            },
        });
    }
    private async run(){
        if(this.active)return;
        if(this.mode==='region'&&!this.region.box){this.status.textContent=t('convert.pageRegion');return;}
        const start=performance.now(),meta={operationId:this.options.id,attemptId:randomUUID(),page:this.options.page,stage:this.mode};
        this.active=this.fields.disabled=true;this.footer();this.status.textContent=t('convert.pageWorking');
        try{
            const version=await this.attempt();
            this.life.signal.throwIfAborted();
            this.compare(version);
            log.info('document.redo',{...meta,result:'success',durationMs:performance.now()-start});
        }catch(error){
            if(this.life.signal.aborted)return;
            const code=recognitionCode(error);
            this.configure();
            const hint=code==='OCR_EMPTY'?'convert.pageEmpty':code==='OCR_TRUNCATED'?'convert.pageCut':'convert.pageError';
            this.status.textContent=t(hint)+' ('+code+')';
            log.warn('document.redo',{...meta,result:'failure',code,durationMs:performance.now()-start});
        }finally{this.active=this.fields.disabled=false;}
    }
    private compare(version:PageVersion){
        this.fields.hidden=true;
        const {id,text,asset,edited,job,page}=this.options;
        this.status.textContent=t(edited?'convert.editedPage':'convert.compare');
        const output=new ConversionOutput(version.parts!,id);
        this.comparison=new AbortController();
        const pane=(title:string,body:string,read:PageOptions['asset'])=>{
            const proof=new Proofreader(this.comparison!.signal,id,(_,name)=>read(name),()=>{});
            proof.show(new Map([[1,body]]));proof.locked=true;
            proof.panel.prepend(el('strong',title));return proof.panel;
        };
        this.content.replaceChildren(pane(t('convert.before'),text,asset),pane(t('convert.after'),output.markdown,async name=>output.figures.get(name)));
        const append=this.mode==='region'&&job.completed.has(page)&&!job.skipped(page)?[button(t('convert.appendPage'),()=>this.append(version))]:[];
        this.footer(button(t('convert.againPage'),()=>this.configure()),...append,button(t('convert.applyPage'),()=>this.close({version})));
    }
    private append(version:PageVersion){
        const {job,page,id,text}=this.options,old=job.snapshot(page);
        let count=old.layout!.filter(block=>block.kind==='figure').length;
        const parts=version.parts!.map(part=>typeof part==='string'?part:new File([part],'page-'+page+'-fig-'+(++count)+'.png',{type:part.type}));
        const edit=text+'\n\n'+new ConversionOutput(parts,id).markdown;
        this.close({edit,version:{...version,parts:[...old.parts!,...parts],layout:[...old.layout!,...version.layout!]}});
    }
}
export function redoPage(options:PageOptions){return new PageRedo(options).show();}
