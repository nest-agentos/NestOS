import {t} from '@nestos/common';
import {recognitionCode} from '@nestos/ocr';
import type {PageOptions,Replacement} from './page-redo';
import {Proofreader} from './proofreader';
import {ConversionOutput} from './files';

function button(title:string,action:()=>void){
    const b=document.createElement('button');
    b.type='button';b.textContent=title;b.onclick=action;return b;
}
class ManualPage {
    private life=new AbortController();
    private dialog=document.createElement('dialog');
    private status=document.createElement('output');
    private finish!:(value?:Replacement)=>void;
    private entry:Proofreader;
    private replace=button(t('convert.manualApply'),()=>this.accept());
    private append:HTMLButtonElement;
    private busy=false;
    constructor(private options:PageOptions){
        const {job,page,id}=options;
        this.append=button(t(job.failed.has(page)?'convert.keepAndAppend':'convert.appendPage'),()=>void this.add());
        this.append.hidden=job.skipped(page);
        this.entry=new Proofreader(this.life.signal,id,async()=>undefined,()=>this.update());
        this.entry.show(new Map([[1,'']]));
        this.update();
    }
    private update(){
        this.replace.disabled=this.append.disabled=this.busy||!this.entry.content.trim();
    }
    private close(result?:Replacement){
        this.life.abort();this.dialog.close();this.dialog.remove();this.finish(result);
    }
    show(){
        const {job,page,signal,edited}=this.options;
        const title=document.createElement('h2'),help=document.createElement('p'),actions=document.createElement('footer');
        title.textContent=t('convert.manual')+' · '+t('convert.onePage',{page});
        help.textContent=t('convert.manualHelp')+(edited?' '+t('convert.editedPage'):'');
        this.status.textContent=t('convert.skipHelp');
        this.dialog.className='document-conversion page-manual';
        this.dialog.setAttribute('aria-label',t('convert.manual'));
        this.dialog.oncancel=e=>{e.preventDefault();this.close();};
        actions.append(button(t('convert.cancel'),()=>this.close()),
            button(t('convert.skip'),()=>this.close({version:job.skip(page)})),
            button(t('convert.keepImage'),()=>void this.original(false)),this.append,this.replace);
        this.dialog.append(title,help,this.entry.panel,this.status,actions);
        signal.throwIfAborted();
        signal.addEventListener('abort',()=>this.close(),{once:true,signal:this.life.signal});
        document.body.append(this.dialog);this.dialog.showModal();
        this.entry.beginInput(t('convert.pasteHere'));
        return new Promise<Replacement|undefined>(resolve=>this.finish=resolve);
    }
    private accept(){
        const {job,page}=this.options;
        this.close({version:job.manual(page,this.entry.content)});
    }
    private async add(){
        const {job,page,text}=this.options;
        if(job.failed.has(page))return this.original(true);
        this.close({version:job.snapshot(page),edit:text+'\n\n'+this.entry.content});
    }
    private withOriginal(image:string){
        const {job,page,text,edited}=this.options;
        const marker='> '+t('convert.unrecognized',{index:page,code:job.failed.get(page)!});
        const previous=edited?text.replace(marker,'').trim():'';
        const original=/!\[original-\d+\.\w+\]\(@asset\/[\w.-]+-original-\d+\.\w+\)/;
        const base=original.test(previous)?previous.replace(original,image):[image,previous].filter(Boolean).join('\n\n');
        return base+'\n\n'+this.entry.content;
    }
    private async original(append:boolean){
        if(this.busy)return;
        this.busy=this.entry.locked=true;this.update();
        this.status.textContent=t('convert.pageWorking');
        const {job,page,id}=this.options;
        try{
            const version=await job.preview(page,'original',this.life.signal);
            this.life.signal.throwIfAborted();
            const edit=append?this.withOriginal(new ConversionOutput(version.parts!,id).markdown):undefined;
            this.close({version,edit});
        }catch(error){
            this.status.textContent=t('convert.pageError')+' ('+recognitionCode(error)+')';
            this.busy=this.entry.locked=false;this.update();
        }
    }
}
export function manualPage(options:PageOptions){return new ManualPage(options).show();}
