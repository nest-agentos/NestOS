import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {recognitionCode} from '@nestos/ocr';
import {pathUtils} from '@nestos/vfs-core';
import {FolderJob,folderImage,folderTarget,planFolder,type FolderPlan} from './folder';
import type {Host} from './dialog';
import {conversionHeading} from './conversion-heading';
import {Proofreader} from './proofreader';
import {SourcePreview} from './source-preview';
import './dialog.css';

const log=createModuleLogger('folder-conversion');
function node<K extends keyof HTMLElementTagNameMap>(tag:K,text='') {
    const el=document.createElement(tag);el.textContent=text;return el;
}
function field(title:string,control:HTMLElement) {
    const label=node('label',title);label.append(control);return label;
}

class BatchDialog {
    private dialog=node('dialog');
    private fields=node('fieldset');
    private book=node('button',t('convert.cards.book'));
    private mode:'combined'|'multiple'|'book'='combined';
    private title=node('input');
    private mono=node('input');
    private help=node('p',t('convert.batchHelp'));
    private summary=node('p');
    private status=node('p');
    private files=node('ol');
    private bar=node('progress');
    private start=node('button',t('convert.batchStart'));
    private cancel=node('button',t('convert.cancel'));
    private life=new AbortController();
    private operationId=randomUUID();
    private save=node('button',t('convert.correct'));
    private open=node('button',t('convert.open'));
    private proof=new Proofreader(this.life.signal,this.operationId,(i,name)=>this.job!.asset(i,name),()=>this.actions());
    private plan!:FolderPlan;
    private job?:FolderJob;
    private ready?:Promise<boolean>;
    private original!:SourcePreview;
    private selected=1;
    private results=false;
    private busy=false;
    constructor(private host:Host){}
    private get combined(){return this.mode==='combined';}
    async show() {
        const {path,fs,signal}=this.host;
        this.dialog.className='document-conversion';
        this.dialog.setAttribute('aria-label',t('convert.batchTitle'));
        this.dialog.oncancel=e=>{e.preventDefault();this.cancel.click();};
        this.cancel.onclick=()=>{if(!this.proof.edits.size||window.confirm(t('convert.discard')))this.close();};
        this.save.onclick=()=>void this.correct();
        this.open.onclick=()=>void this.openSaved();
        signal.addEventListener('abort',()=>this.close(),{once:true,signal:this.life.signal});
        this.status.setAttribute('role','status');
        this.status.textContent=t('convert.prepare');
        const footer=node('footer');footer.append(this.cancel,this.open,this.book,this.save,this.start);
        this.book.hidden=true;this.book.onclick=()=>void this.cards();
        this.open.hidden=this.save.hidden=this.bar.hidden=this.start.hidden=true;
        const controls=node('div');
        controls.className='document-conversion__controls';
        this.dialog.append(conversionHeading(t('convert.batchTitle'),path,this.title),controls);
        controls.append(this.fields,this.help,this.files,this.summary,this.bar,this.status,this.proof.panel,footer);
        document.body.append(this.dialog);this.dialog.showModal();
        try {
            this.plan=await planFolder(fs,path,this.life.signal);
            if(this.life.signal.aborted)return;
            if(!this.plan.images.length){this.status.textContent=t('convert.batchEmpty');return;}
            this.controls();
        }catch(error){this.status.textContent=t('convert.batchError')+' ('+recognitionCode(error)+')';}
    }
    private close() {
        this.life.abort();this.dialog.close();this.dialog.remove();
    }
    private outputModes() {
        const group=node('fieldset');
        group.className='document-conversion__modes';
        group.append(node('legend',t('convert.batchMode')));
        const add=(mode:BatchDialog['mode'],title:string)=>{
            const radio=node('input');
            radio.type='radio';
            radio.name='output-'+this.operationId;
            radio.value=mode;
            radio.checked=this.mode===mode;
            radio.onchange=()=>{this.mode=mode;this.describe();this.list();};
            group.append(field(title,radio));
        };
        add('combined',t('convert.batchSingle'));
        add('multiple',t('convert.batchMany'));
        if(this.host.study)add('book',t('convert.cards.bookTitle'));
        return group;
    }
    private controls() {
        this.title.value=(pathUtils.basename(this.host.path)||t('convert.batchRoot'))+'.md';
        this.mono.type='checkbox';
        const filter=field(t('convert.color'),this.mono);
        filter.append(node('small',t('convert.filterMode')));
        this.fields.append(this.outputModes(),filter);
        this.title.oninput=()=>this.describe();
        this.start.hidden=false;this.start.onclick=()=>void this.run();
        this.original=new SourcePreview(this.dialog,{
            count:this.plan.images.length,name:i=>this.plan.images[i-1]!.name,
            image:(i,signal)=>folderImage(this.host.fs,this.plan.images[i-1]!,signal),
            onSelect:i=>{this.selected=i;this.list();this.proof.select(i);this.actions();},
        },this.life.signal,this.operationId);
        this.describe();
    }
    private describe() {
        const {images,targets,occupied}=this.plan;
        this.title.disabled=false;this.title.readOnly=!this.combined;
        this.title.hidden=!this.combined;
        const count=this.mode!=='multiple'?images.length:targets.size;
        this.summary.textContent=t('convert.batchCount',{count,skip:images.length-count});
        this.start.disabled=count===0;
        this.status.textContent='';
        if(this.combined && occupied.has(this.title.value.trim().toLowerCase())){
            this.status.textContent=t('convert.conflict');this.start.disabled=true;
        }
    }
    private list() {
        const {images,targets}=this.plan;
        const start=Math.floor((this.selected-1)/100)*100;
        this.files.start=this.results?1:start+1;
        if(this.results){
            const rows=Array.from(this.job!.failures,([i,code])=>this.row(i,' ('+code+')'));
            this.files.replaceChildren(...rows);
            return;
        }
        this.files.replaceChildren(...images.slice(start,start+100).map((_,index)=>{
            const i=start+index+1,target=targets.get(i);
            const output=target ? pathUtils.basename(target):t('convert.batchSkipped');
            return this.row(i,this.mode!=='multiple'?'':' → '+output);
        }));
    }
    private row(i:number,suffix:string) {
        const item=node('li'),link=node('button',this.plan.images[i-1]!.name+suffix);
        link.type='button';
        link.setAttribute('aria-current',String(i===this.selected));
        link.onclick=()=>this.original.inspect(i);
        item.append(link);
        return item;
    }
    private async create() {
        const {ocr,fs}=this.host;
        const target=this.combined?folderTarget(this.plan,this.title.value):undefined;
        const service=await ocr.documentService();
        return new FolderJob({fs,plan:this.plan,target,book:this.mode==='book',monochrome:this.mono.checked,operationId:this.operationId,
            recognize:async(image,signal)=>{
                this.ready??=service.ready();
                if(!await this.ready)throw new Error('OCR_NO_CONNECTION');
                return service.recognize(image,signal,'layout');
            }});
    }
    private async run() {
        if(this.busy)return;
        const started=performance.now();
        this.ready=undefined;
        this.busy=true;this.start.disabled=this.fields.disabled=this.title.disabled=true;this.actions();
        this.cancel.textContent=t('convert.batchStop');
        let code:string|undefined;
        try {
            const job=this.job??=await this.create();
            this.bar.hidden=false;this.bar.max=job.pages.length;
            await job.run(this.life.signal,(i,done)=>{
                this.bar.value=done;
                this.status.textContent=t('convert.batchProgress',{name:this.plan.images[i-1]!.name,done,total:job.pages.length});
            });
            code=job.failures.values().next().value;
            await this.finish(job);
        }catch(error){
            code=recognitionCode(error);
            this.status.textContent=t(this.message(code))+' ('+code+')';
            if(code==='EEXIST'&&!this.job?.written.size)this.job=undefined;
        }finally{
            this.busy=this.start.disabled=false;this.fields.disabled=this.title.disabled=!!this.job;
            this.cancel.textContent=t('convert.close');this.actions();
            const result=this.life.signal.aborted?'cancelled':code?'failure':'success';
            log.info('folder.convert',{operation:'folder.convert',operationId:this.operationId,stage:'convert',code,result,
                written:this.job?.written.size,failed:this.job?.failures.size,durationMs:Math.round(performance.now()-started)});
        }
    }
    private message(code:string) {
        if(code==='OCR_SOURCE_CHANGED'||code==='OCR_TARGET_CHANGED')return 'convert.changed';
        return code==='EEXIST'?'convert.conflict':'convert.batchError';
    }
    private async finish(job:FolderJob) {
        const failed=job.failures.size,saved=job.written.size,skip=this.plan.images.length-job.pages.length;
        this.bar.value=job.pages.length-failed;
        this.summary.textContent=t('convert.batchResult',{saved,failed,skip});
        this.status.textContent=failed&&saved?t('convert.batchPending'):'';
        this.results=true;
        this.original.previewMode(this.mono.checked,true);
        if(failed)this.original.show(job.failures.keys().next().value!);
        this.list();
        if([...job.failures.values()].includes('OCR_EMPTY')){
            this.status.append(t(this.mono.checked?'convert.emptyFilter':'convert.emptyImage'));
        }
        this.start.hidden=!failed;
        this.start.textContent=job.pendingRequests>failed?t('convert.retrySplit',{count:job.pendingRequests}):t('convert.batchRetry');
        if(this.life.signal.aborted||!job.sheets.size)return;
        this.book.hidden=!this.host.study;

        this.fields.hidden=this.bar.hidden=this.help.hidden=true;
        this.proof.show(job.sheets);
        if(this.mode==='book'&&!failed)await this.cards();
        if(!failed&&!job.sheets.has(this.selected))this.original.show(job.sheets.keys().next().value!);
        try {await this.host.refresh();}catch{this.status.textContent=t('convert.batchRefresh');}
    }
    private async cards(){
        const job=this.job!,sources=this.plan.images;
        const sheets=Array.from(this.proof.pages().size?this.proof.pages():job.sheets,([page,content])=>({
            name:sources[page-1]!.name,page,content,blocks:job.layouts.get(page),failed:job.failures.has(page)}));
        const {showBook}=await import('./questions/dialog');
        showBook({...this.host,signal:this.life.signal},{monochrome:this.mono.checked,sheets,sources,asset:async(i,name)=>{
            for(const n of [i,...job.pages.filter(p=>p!==i)]){const blob=await job.asset(n,name);if(blob)return blob;}
        },image:i=>folderImage(this.host.fs,sources[i-1]!,this.life.signal),done:()=>this.close()});
    }
    private actions(){
        if(!this.job)return;
        this.proof.locked=this.busy;
        this.open.hidden=!this.job.written.has(this.combined?0:this.selected);
        this.book.disabled=this.busy;
        this.save.hidden=!this.proof.edits.size||this.mode==='book';
        this.open.disabled=this.start.disabled=this.busy||!this.save.hidden;
        this.save.disabled=this.busy;
    }
    private async openSaved(){
        const path=this.job?.written.get(this.combined?0:this.selected);
        if(!path||this.busy||this.proof.edits.size)return;
        try {await this.host.open(path);this.close();}
        catch{this.status.textContent=t('convert.saved');}
    }
    private async correct(){
        if(!this.job||this.busy)return;
        this.busy=this.cancel.disabled=true;this.actions();
        const started=performance.now();
        let code:string|undefined;
        try{
            await this.job.correct(this.proof.edits,this.life.signal);
            await this.finish(this.job);
            this.status.textContent=t('convert.corrected');
        }catch(error){
            code=recognitionCode(error);
            this.status.textContent=t(this.message(code))+' ('+code+')';
        }finally{
            this.busy=this.cancel.disabled=false;this.actions();
            log.info('folder.correct',{operation:'folder.correct',operationId:this.operationId,stage:'save',
                code,result:code?'failure':'success',durationMs:Math.round(performance.now()-started)});
        }
    }
}

export async function convertFolder(host:Host){
    const {ensureLocaleDomain} = await import('@nestos/common');
    await ensureLocaleDomain('convert');
    if(!host.signal.aborted)await new BatchDialog(host).show();
}
