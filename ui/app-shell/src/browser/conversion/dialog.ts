import {createModuleLogger, randomUUID, t, type LocaleKey} from '@nestos/common';
import {guessMimeType,type FSNode,type IFileSystem} from '@nestos/vfs-core';
import {DocumentJob, pageRange, recognitionCode, type DocumentMode, type PageSource} from '@nestos/ocr';
import type {OcrConfigurationControls} from '../../configuration/ocr-controls';
import {checkSource,checkTarget,ConversionOutput,fileTarget,outputName} from './files';
import {documentParts} from './partial';
import {conversionHeading} from './conversion-heading';
import {Proofreader} from './proofreader';
import {SourcePreview} from './source-preview';
import './dialog.css';

export interface Host {
    study?:boolean;generation?:import('@nestos/mdxeditor').StudyGeneration;
    fs:IFileSystem; path:string; signal:AbortSignal; ocr:OcrConfigurationControls;
    open(path:string):Promise<void>;
    refresh():Promise<void>;
}
const log=createModuleLogger('document-conversion');
const messages: Record<string,LocaleKey>={
    EEXIST:'convert.conflict',EROFS:'convert.permission',EACCES:'convert.permission',
    OCR_SOURCE_CHANGED:'convert.changed', OCR_PAGE_RANGE:'convert.pages',OCR_PDF_PASSWORD:'convert.password',
    OCR_FILENAME:'convert.invalid',OCR_UNSUPPORTED:'convert.unsupported',OCR_EMPTY:'convert.empty',
};
function element<K extends keyof HTMLElementTagNameMap>(tag:K,text='') {
    const node=document.createElement(tag);
    if (text) node.textContent=text;
    return node;
}
function field(label:string,input:HTMLElement) {
    const wrapper=element('label',label);
    wrapper.append(input);return wrapper;
}
function button(label:string,action:()=>void) {
    const b=element('button',label);b.type='button';b.onclick=action;return b;
}

class Conversion {
    private dialog=element('dialog');
    private fields=element('fieldset');
    private title=element('input');
    private mode=element('select');
    private book=element('input');
    private range=element('input');
    private mono=element('input');
    private advice=element('p');
    private status=element('div');
    private bar=element('progress');
    private actions=element('footer');
    private retry?:HTMLButtonElement;
    private lifetime=new AbortController();
    private operationId=randomUUID();
    private job?:DocumentJob;
    private ready?:Promise<boolean>;
    private output?:ConversionOutput;
    private busy=false;
    private saving=false;
    private source!:FSNode;
    private file!:Blob;
    private pages!:PageSource;
    private original!:SourcePreview;
    private proof=new Proofreader(this.signal,this.operationId,async(_,name)=>this.output?.figures.get(name),()=>{
        if(this.retry)this.retry.disabled=[...this.proof.edits.keys()].some(i=>this.job?.failed.has(i));
    });
    private get signal(){return this.lifetime.signal;}
    private get pdf(){return this.file.type==='application/pdf';}
    constructor(private host:Host) {}
    async show() {
        this.dialog.className='document-conversion';
        this.dialog.setAttribute('aria-label',t('convert.title'));
        this.dialog.oncancel=e=>{e.preventDefault();if(!this.saving)this.cancel();};
        this.status.setAttribute('role','status');
        this.title.value=outputName(this.host.path);
        this.title.required=true;
        this.bar.hidden=true;
        const controls=element('div');
        controls.className='document-conversion__controls';
        this.dialog.append(conversionHeading(t('convert.title'),this.host.path,this.title),controls);
        controls.append(this.fields,this.advice,this.bar,this.status,this.proof.panel,this.actions);
        this.host.signal.addEventListener('abort',()=>this.close(),{once:true,signal:this.signal});
        document.body.append(this.dialog);
        this.dialog.showModal();
        this.status.textContent=t('convert.prepare');
        await this.run('prepare',()=>this.prepare());
    }
    private close() {
        this.lifetime.abort();this.dialog.close();this.dialog.remove();
    }
    private cancel(){
        if(!this.proof.edits.size||window.confirm(t('convert.discard')))this.close();
    }
    private async prepare() {
        const {fs,path}=this.host,signal=this.signal;
        const node=await fs.driver.getNode(path,{signal});
        if (!node || node.type!=='file' || node.metadata._readOnly) throw new Error('EACCES');
        this.source=node;
        const type=/\.avif$/i.test(path)?'image/avif':guessMimeType(path);
        const bytes=await fs.driver.readContent(path,{encoding:'binary',signal});
        signal.throwIfAborted();
        this.file=new Blob([bytes],{type});
        this.pages=this.pdf ? await (await import('./pdf-source')).pdfSource(this.file,signal)
            : {count:1,image:async()=>this.file};
        signal.throwIfAborted();
        this.original=new SourcePreview(this.dialog,{
            count:this.pages.count,image:this.pages.image,onSelect:i=>this.proof.select(i),
            name:index=>this.pdf?t('convert.page',{index}):t('convert.original'),
        },signal,this.operationId);
        this.mono.type='checkbox';
        this.mode.onchange=()=>this.changeMode();
        if(this.pdf)this.pdfFields();
        this.fields.append(field(t('convert.color'),this.mono));
        if(this.host.study){
            this.book.type='checkbox';
            this.fields.append(field(t('convert.cards.book'),this.book));
        }
        this.reset();
    }
    private pdfFields() {
        for(const key of ['auto','local','ocr','pdf'] as const)this.mode.add(new Option(t(`convert.${key}`),key));
        this.range.placeholder=t('convert.all');
        this.range.onchange=()=>{
            try {this.original.show(pageRange(this.range.value,this.pages.count)[0]!);}
            catch { /* The submit action reports invalid ranges. */ }
        };
        this.fields.append(field(t('convert.mode'),this.mode),field(t('convert.range',{count:this.pages.count}),this.range));
    }
    private changeMode() {
        const full=this.mode.value==='pdf', local=this.mode.value==='local';
        this.range.disabled=full;
        if (full) this.range.value='';
        this.mono.disabled=full||local;
        if (this.mono.disabled) this.mono.checked=false;
        this.advice.textContent=t(full?'convert.privacyPdf':local?'convert.privacyLocal':'convert.privacy');
    }
    private restart(){
        if(!this.proof.edits.size||window.confirm(t('convert.discard')))this.reset();
    }
    private reset() {
        this.job=undefined;this.output=undefined;this.proof.reset();this.retry=undefined;
        this.fields.hidden=false;this.fields.disabled=false;
        this.bar.hidden=true;this.status.textContent='';this.changeMode();
        this.buttons(button(t('convert.start'),()=>void this.run('convert',()=>this.convert())));
    }
    private buttons(...choices:HTMLButtonElement[]) {
        this.actions.replaceChildren(button(t('convert.cancel'),()=>this.cancel()),...choices);
    }
    private async run(stage:string,task:()=>Promise<void>) {
        if(this.busy || this.signal.aborted)return;
        const started=performance.now(),meta={operation:'document.convert',operationId:this.operationId,stage};
        this.busy=true;this.saving=stage==='save';
        this.fields.disabled=true;this.title.disabled=true;
        this.actions.replaceChildren();
        if(!this.saving)this.buttons();
        try {
            await task();
            const failed=this.job?.failed.size ?? 0;
            log.info('document.convert',{...meta,failed,result:failed?'partial':'success',durationMs:Math.round(performance.now()-started)});
        } catch (error) {
            if(this.signal.aborted)return;
            const code=recognitionCode(error);
            log.warn('document.convert',{...meta,code,result:'failure',durationMs:Math.round(performance.now()-started)});
            this.failure(stage,code);
        } finally {
            this.busy=this.saving=false;
            this.title.disabled=!!this.output?.created;
            this.fields.disabled=!!this.job;
        }
    }
    private failure(stage:string,code:string) {
        if(stage==='prepare')this.buttons();
        else if(stage==='save'&&this.job?.failed.size&&!this.output?.created)this.partialButtons(this.job);
        else if(stage==='save')this.saveButtons();
        else this.reset();
        const message=this.output?.created?'convert.partial':messages[code]??'convert.error';
        this.status.textContent=t(message)+' ('+code+')';
        if(code==='EEXIST')this.title.select();
        if(code==='OCR_NO_CONNECTION'||code==='OCR_FAILED')this.configButton();
    }
    private configButton() {
        this.actions.prepend(button(t('convert.config'),()=>{
            this.close();void this.host.ocr.configure();
        }));
    }
    private async convert() {
        const {path,fs,ocr}=this.host;
        const pages=pageRange(this.range.value,this.pages.count);
        await Promise.all([this.book.checked?undefined:checkTarget(fs,fileTarget(path,this.title.value)),checkSource(fs,this.source)]);
        this.signal.throwIfAborted();
        const service=async()=>{
            const target=await ocr.documentService();
            this.ready ??= target.ready();
            if (!await this.ready) throw new Error('OCR_NO_CONNECTION');
            this.signal.throwIfAborted();
            return target;
        };
        this.job=new DocumentJob({source:this.pages,pages,mode:(this.mode.value||'ocr') as DocumentMode,
            monochrome:this.mono.checked,
            recognize:async(image,signal)=>(await service()).recognize(image,signal,'layout'),
            upload:async signal=>(await service()).recognizePages(this.file,signal)});
        await this.process();
    }
    private async process() {
        const job=this.job!,total=job.options.pages.length,started=performance.now();
        const full=job.options.mode==='pdf'&&!job.failed.size;
        this.ready=undefined;
        this.bar.hidden=false;this.bar.max=total;
        this.bar.removeAttribute('value');
        this.status.textContent=full?t('convert.sending'):t('convert.prepare');
        this.proof.locked=true;
        try {
            await job.run(this.signal,page=>{
                this.bar.value=job.completed.size;
                this.status.textContent=t('convert.working',{done:job.completed.size,total,page});
            });
        } catch(error) {
            this.signal.throwIfAborted();
            if(!full)throw error;
            for(const page of job.options.pages)job.failed.set(page,recognitionCode(error));
        }
        this.signal.throwIfAborted();
        this.bar.value=job.completed.size;
        await this.review(job);
        if(this.book.checked&&!job.failed.size)await this.cards();
        if (job.failed.size) return this.incomplete(job,started);
        this.original.show(job.options.pages[0]!);
        this.advice.textContent='';
        this.status.textContent='';
        this.saveButtons();
    }
    private async review(job:DocumentJob) {
        const sheets=new Map<number,string>(),id=this.operationId;
        this.output=new ConversionOutput(await documentParts(job,this.signal,{sheets,id}),id);
        this.signal.throwIfAborted();
        this.fields.hidden=this.bar.hidden=true;
        this.proof.show(sheets);
        this.proof.locked=false;
    }
    private incomplete(job:DocumentJob,started:number) {
        const [first,code]=job.failed.entries().next().value!;
        this.original.show(first);
        const details=element('details'),summary=element('summary',t('convert.failed',{count:job.failed.size}));
        details.append(summary,element('span',t(job.options.mode==='local'?'convert.keepLocal':'convert.keep')));
        const failed=Array.from(job.failed,([page,reason])=>{
            const label=this.pdf?t('convert.page',{index:page}):this.source.name;
            const row=element('span');
            const key=this.failureHint(job,reason);
            row.append(button(label,()=>this.original.inspect(page)),' ',t(key)+' ('+reason+')');
            return row;
        });
        details.append(...failed);
        this.status.replaceChildren(details);
        log.warn('document.convert',{operation:'document.convert',operationId:this.operationId,stage:'pages',result:'partial',code,failed:failed.length,durationMs:Math.round(performance.now()-started)});
        this.partialButtons(job);
    }
    private partialButtons(job:DocumentJob){
        const code=job.failed.values().next().value;
        this.advice.textContent='';
        const retry=this.retry=this.retryButton(job);
        const save=button(t('convert.save'),()=>void this.run('save',()=>this.save()));
        this.buttons(button(t('convert.restart'),()=>this.restart()),retry,...this.cardsButton(),save);
        if(code==='OCR_NO_CONNECTION'||code==='OCR_FAILED')this.configButton();
    }
    private retryButton(job:DocumentJob) {
        const mode=job.options.mode;
        const title=mode==='local'?'convert.retryLocal':mode==='pdf'?'convert.retryPdf':'convert.retry';
        const retry=button(t(title),()=>void this.run('retry',async()=>{
            if(mode==='local'||mode==='pdf')job.options.mode='ocr';
            await this.process();
        }));
        if ([...job.failed.values()].includes('OCR_TRUNCATED'))retry.textContent=t('convert.retrySplit',{count:job.pendingRequests});
        retry.title=t(mode==='local'?'convert.keepLocal':'convert.keep');
        return retry;
    }
    private failureHint(job:DocumentJob,reason:string):LocaleKey {
        if(reason!=='OCR_EMPTY')return messages[reason]??'convert.error';
        if(job.options.mode==='local')return 'convert.emptyLocal';
        if(job.options.monochrome)return 'convert.emptyFilter';
        return this.pdf?'convert.emptyPage':'convert.emptyImage';
    }
    private async cards(){
        const job=this.job!;
        const sheets=Array.from(this.proof.pages(),([page,content])=>({name:this.source.name,page,content,
            blocks:job.layouts.get(page),failed:job.failed.has(page)}));
        const {showBook}=await import('./questions/dialog');
        showBook({...this.host,signal:this.signal},{sources:[this.source],sheets,asset:async(_,name)=>this.output?.figures.get(name),
            image:i=>this.pages.image(i),done:()=>this.close()});
    }
    private cardsButton(){
        if(!this.host.study||this.output?.created)return [];
        return [button(t('convert.cards.book'),()=>void this.cards())];
    }
    private saveButtons() {
        this.proof.locked=!!this.output?.created;
        const back=button(t('convert.back'),()=>this.restart());
        back.hidden=!!this.output?.created;
        this.buttons(back,...this.cardsButton(),button(t('convert.save'),()=>void this.run('save',()=>this.save())));
    }
    private async save() {
        const {fs,open,path}=this.host;
        this.status.textContent=t('convert.saving');
        this.proof.locked=true;
        const saved=await this.output!.save(fs,this.source,fileTarget(path,this.title.value),this.proof.content,this.signal);
        this.signal.throwIfAborted();
        try {await open(saved);this.close();}
        catch {
            this.status.textContent=t('convert.saved');
            this.actions.replaceChildren(button(t('convert.close'),()=>this.close()));
        }
    }
}
export async function convertDocument(host:Host) {
    if(!host.signal.aborted)await new Conversion(host).show();
}
