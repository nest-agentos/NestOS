import {PreviewMode} from './preview-mode';
import {CALENDAR_ICONS,createModuleLogger,t} from '@nestos/common';
import {recognitionCode} from '@nestos/ocr';

const log=createModuleLogger('conversion-preview');

interface Source {
    count:number;
    name(index:number):string;
    image(index:number,signal:AbortSignal):Promise<Blob>;
    onSelect?(index:number):void;
}

function control(title:string,action:()=>void,icon?:string) {
    const button=document.createElement('button');
    button.type='button';
    button.title=title;
    button.setAttribute('aria-label',title);
    if(icon)button.innerHTML=icon;
    else button.textContent=title;
    button.onclick=action;
    return button;
}

export class SourcePreview {
    private frame=document.createElement('div');
    private tools=document.createElement('div');
    private label=document.createElement('strong');
    private position=document.createElement('input');
    private prev=control(t('convert.prev'),()=>this.show(this.index-1),CALENDAR_ICONS.prev);
    private next=control(t('convert.next'),()=>this.show(this.index+1),CALENDAR_ICONS.next);
    private zoom=control(t('convert.zoom'),()=>this.scale());
    private mode=new PreviewMode(()=>this.refresh());
    private raw?:Blob;
    private index=0;
    private visit?:AbortController;
    private url?:string;

    constructor(private dialog:HTMLDialogElement,private source:Source,private signal:AbortSignal,private operationId:string,initialPage=1) {
        const panel=document.createElement('section'),tools=this.tools;
        panel.className='document-conversion__original';
        panel.setAttribute('aria-label',t('convert.original'));
        this.frame.className='document-conversion__canvas';
        tools.className='document-conversion__tools';
        tools.append(this.label);
        if(source.count>1)this.navigation(tools);
        tools.append(this.zoom);
        this.mode.panel.hidden=true;
        panel.append(tools,this.mode.panel,this.frame);
        dialog.classList.add('document-conversion--preview');
        dialog.append(panel);
        signal.addEventListener('abort',()=>{this.raw=undefined;this.release();},{once:true});
        this.show(initialPage);
    }

    private navigation(tools:HTMLElement) {
        const field=this.position;
        field.type='number';field.min='1';field.max=String(this.source.count);
        field.setAttribute('aria-label',t('convert.jump'));
        field.onchange=()=>this.show(field.valueAsNumber);
        field.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();field.blur();}};
        tools.append(this.prev,field,'/ '+this.source.count,this.next);
    }

    private scale() {
        const enlarged=this.frame.classList.toggle('is-enlarged');
        const title=t(enlarged?'convert.fit':'convert.zoom');
        this.zoom.title=this.zoom.textContent=title;
        this.zoom.setAttribute('aria-label',title);
        this.frame.scrollTop=this.frame.scrollLeft=0;
    }

    private release() {
        this.visit?.abort();
        if(this.url)URL.revokeObjectURL(this.url);
        this.url=undefined;
        this.frame.replaceChildren();
    }

    previewMode(filtered:boolean,review=false){
        if(review&&!this.mode.panel.hidden)return;
        this.mode.panel.hidden=!review;
        if(filtered===this.mode.filtered)return;
        this.mode.set(filtered);
        this.refresh();
    }
    mountTools(bar:HTMLElement){this.tools.append(bar);}
    reloadImage(){this.raw=undefined;this.refresh();}
    private refresh(){
        this.release();
        this.show(this.index);
    }

    inspect(index:number) {
        this.show(index);
        this.dialog.scrollTop=0;
    }

    show(index:number) {
        const valid=Number.isInteger(index)&&index>=1&&index<=this.source.count;
        this.position.value=String(valid?index:this.index);
        if(!valid||this.signal.aborted||this.index===index&&this.visit&&!this.visit.signal.aborted)return;
        this.release();
        const changed=this.index!==index;
        if(changed)this.raw=undefined;
        this.index=index;
        this.visit=new AbortController();
        this.prev.disabled=index===1;
        this.next.disabled=index===this.source.count;
        this.zoom.disabled=true;
        this.label.title=this.label.textContent=this.source.name(index);
        this.frame.textContent=t('convert.prepare');
        if(changed)this.source.onSelect?.(index);
        void this.load(index,this.visit.signal);
    }

    private async load(index:number,signal:AbortSignal) {
        const started=performance.now();
        const meta={operation:'document.preview',stage:'load',operationId:this.operationId,index};
        try {
            const raw=this.raw??await this.source.image(index,signal);
            signal.throwIfAborted();
            this.raw=raw;
            const blob=await this.mode.image(raw,signal);
            signal.throwIfAborted();
            const img=document.createElement('img');
            img.alt=this.label.title;
            img.src=this.url=URL.createObjectURL(blob);
            await img.decode();
            signal.throwIfAborted();
            img.onclick=()=>this.scale();
            this.frame.replaceChildren(img);
            this.frame.scrollTop=this.frame.scrollLeft=0;
            this.zoom.disabled=false;
            log.info('document.preview',{...meta,result:'success',durationMs:Math.round(performance.now()-started)});
        }catch(error){
            if(signal.aborted)return;
            const code=this.url?'OCR_DECODE_FAILED':recognitionCode(error);
            this.raw=undefined;this.release();
            this.frame.append(t('convert.previewError')+' ('+code+') ',control(t('convert.reload'),()=>this.show(index)));
            log.warn('document.preview',{...meta,code,result:'failure',durationMs:Math.round(performance.now()-started)});
        }
    }
}
