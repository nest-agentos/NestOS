import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {recognitionCode} from '@nestos/ocr';
import {pathUtils} from '@nestos/vfs-core';
import {FolderJob,folderTarget,planFolder,type FolderPlan} from './folder';
import type {Host} from './dialog';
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
    private mode=node('select');
    private title=node('input');
    private mono=node('input');
    private summary=node('p');
    private status=node('p');
    private files=node('ol');
    private bar=node('progress');
    private start=node('button',t('convert.batchStart'));
    private cancel=node('button',t('convert.cancel'));
    private life=new AbortController();
    private operationId=randomUUID();
    private plan!:FolderPlan;
    private job?:FolderJob;
    private busy=false;
    constructor(private host:Host){}
    private get combined(){return this.mode.value==='combined';}
    async show() {
        const {path,fs,signal}=this.host;
        this.dialog.className='document-conversion';
        this.dialog.setAttribute('aria-label',t('convert.batchTitle'));
        this.dialog.oncancel=e=>{e.preventDefault();this.close();};
        this.cancel.onclick=()=>this.close();
        signal.addEventListener('abort',()=>this.close(),{once:true,signal:this.life.signal});
        this.status.setAttribute('role','status');
        this.status.textContent=t('convert.prepare');
        const footer=node('footer');footer.append(this.cancel,this.start);
        this.bar.hidden=this.start.hidden=true;
        this.dialog.append(node('h2',t('convert.batchTitle')),node('small',path),this.fields,
            node('p',t('convert.batchHelp')),this.files,this.summary,this.bar,this.status,footer);
        document.body.append(this.dialog);this.dialog.showModal();
        try {
            this.plan=await planFolder(fs,path,this.life.signal);
            if(!this.plan.images.length){this.status.textContent=t('convert.batchEmpty');return;}
            this.controls();
        }catch(error){this.status.textContent=t('convert.batchError')+' ('+recognitionCode(error)+')';}
    }
    private close() {
        this.life.abort();this.dialog.close();this.dialog.remove();
    }
    private controls() {
        this.mode.add(new Option(t('convert.batchSingle'),'combined'));
        this.mode.add(new Option(t('convert.batchMany'),'multiple'));
        this.title.value=(pathUtils.basename(this.host.path)||t('convert.batchRoot'))+'.md';
        this.mono.type='checkbox';
        this.fields.append(field(t('convert.batchMode'),this.mode),field(t('convert.target'),this.title),field(t('convert.color'),this.mono));
        this.mode.onchange=()=>this.describe();
        this.title.oninput=()=>this.describe();
        this.start.hidden=false;this.start.onclick=()=>void this.run();
        this.describe();
    }
    private describe() {
        const {images,targets,occupied}=this.plan;
        this.title.parentElement!.hidden=!this.combined;
        const count=this.combined?images.length:targets.size;
        this.summary.textContent=t('convert.batchCount',{count,skip:images.length-count});
        this.start.disabled=count===0;
        this.status.textContent='';
        if(this.combined && occupied.has(this.title.value.trim().toLowerCase())){
            this.status.textContent=t('convert.conflict');this.start.disabled=true;
        }
        this.files.replaceChildren(...images.slice(0,100).map((n,index)=>{
            const target=targets.get(index+1);
            const output=target ? pathUtils.basename(target):t('convert.batchSkipped');
            return node('li',this.combined?n.name:n.name+' → '+output);
        }));
        if(images.length>100)this.files.append(node('li','…'));
    }
    private async create() {
        const {ocr,fs}=this.host;
        const target=this.combined?folderTarget(this.plan,this.title.value):undefined;
        const service=await ocr.documentService();
        if(!await service.ready())throw new Error('OCR_NO_CONNECTION');
        return new FolderJob({fs,plan:this.plan,target,monochrome:this.mono.checked,operationId:this.operationId,
            recognize:(image,signal)=>service.recognize(image,signal,'layout')});
    }
    private async run() {
        if(this.busy)return;
        const started=performance.now();
        this.busy=true;this.start.disabled=this.fields.disabled=true;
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
            this.status.textContent=t(code==='EEXIST'?'convert.conflict':'convert.batchError')+' ('+code+')';
            if(code==='EEXIST'&&!this.job?.written.size)this.job=undefined;
        }finally{
            this.busy=this.start.disabled=false;this.fields.disabled=!!this.job;
            this.cancel.textContent=t('convert.close');
            const result=this.life.signal.aborted?'cancelled':code?'failure':'success';
            log.info('folder.convert',{operation:'folder.convert',operationId:this.operationId,stage:'convert',code,result,
                written:this.job?.written.size,failed:this.job?.failures.size,durationMs:Math.round(performance.now()-started)});
        }
    }
    private async finish(job:FolderJob) {
        const failed=job.failures.size,saved=job.written.size,skip=this.plan.images.length-job.pages.length;
        this.bar.value=job.pages.length-failed;
        this.summary.textContent=t('convert.batchResult',{saved,failed,skip});
        this.status.textContent=failed&&this.combined?t('convert.batchPending'):'';
        this.files.replaceChildren(...Array.from(job.failures,([i,code])=>node('li',this.plan.images[i-1]!.name+' ('+code+')')));
        this.start.hidden=!failed;
        this.start.textContent=job.pendingRequests>failed?t('convert.retrySplit',{count:job.pendingRequests}):t('convert.batchRetry');
        if(!saved || this.life.signal.aborted)return;
        try {
            if(this.combined){await this.host.open(job.written.get(0)!);this.dialog.close();this.dialog.remove();this.life.abort();}
            else await this.host.refresh();
        }catch{this.status.textContent=t('convert.batchRefresh');}
    }
}

export async function convertFolder(host:Host){
    if(!host.signal.aborted)await new BatchDialog(host).show();
}
