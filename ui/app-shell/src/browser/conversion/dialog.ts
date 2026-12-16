import {correctImage,correctionTools,imageCode,saveImageCopy,type Correction,type Operation} from './image-correction';
import {createModuleLogger, randomUUID, t, type LocaleKey} from '@nestos/common';
import {guessMimeType,type FSNode,type IFileSystem} from '@nestos/vfs-core';
import {DocumentJob, pageRange, recognitionCode, type DocumentMode, type PageSource} from '@nestos/ocr';
import type {OcrConfigurationControls} from '../../configuration/ocr-controls';
import {checkSource,checkTarget,ConversionOutput,fileTarget,outputName} from './files';
import {documentParts} from './partial';
import {conversionHeading} from './conversion-heading';
import {Proofreader} from './proofreader';
import {SourcePreview} from './source-preview';
import {guidance,methods,pdfModes,type Methods} from './page-methods';
import {PageDraft} from './page-draft';
import type {Replacement} from './page-redo';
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
    private page=1;
    private options?:Methods;
    private draft?:PageDraft;
    private undos=new Map<number,Replacement & {accepted?:string}>();
    private tools=element('div');
    private redo=button(t('convert.redo'),()=>void this.reprocess());
    private manual=button(t('convert.manual'),()=>void this.reprocess(true));
    private undo=button(t('convert.pageUndo'),()=>void this.undoPage());
    private stash=button(t('convert.draft'),()=>void this.checkpoint());
    private ready?:Promise<boolean>;
    private output?:ConversionOutput;
    private busy=false;
    private saving=false;
    private source!:FSNode;
    private file!:Blob;
    private corrected?:Blob;
    private correction?:Correction;
    private imageTools?:ReturnType<typeof correctionTools>;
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
        this.tools.className='page-actions';
        this.undo.title=t('convert.undoPage');
        this.tools.append(this.undo,this.manual,this.redo);
        this.proof.addTools(this.tools);
        this.stash.title=t('convert.draftTip');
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
        if((!this.proof.edits.size&&!this.undos.size)||window.confirm(t('convert.discard')))this.close();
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
        this.draft=new PageDraft(fs.viewId,path,this.file);
        const recovery=this.draft.load().catch(()=>{});
        const settings=this.pdf?methods(this.host.ocr):undefined;
        this.pages=this.pdf ? await (await import('./pdf-source')).pdfSource(this.file,signal)
            : {count:1,image:async()=>this.corrected??this.file};
        signal.throwIfAborted();
        [this.options]=await Promise.all([settings,recovery]);
        signal.throwIfAborted();
        this.preview(signal);
    }
    private preview(signal:AbortSignal){
        this.original=new SourcePreview(this.dialog,{
            count:this.pages.count,image:i=>this.pages.image(i),
            onSelect:i=>{this.page=i;this.proof.select(i);this.updateTools();},
            name:index=>this.pdf?t('convert.page',{index}):t('convert.original'),
        },signal,this.operationId);
        if(/^image\/(jpeg|png|webp)$/i.test(this.file.type)){
            this.imageTools=correctionTools(action=>this.adjustImage(action));
            this.original.mountTools(this.imageTools.bar);
        }
        this.mono.type='checkbox';
        this.mono.onchange=()=>this.toggleFilter();
        this.mode.onchange=()=>{this.previousMode='';this.changeMode();};
        if(this.pdf)this.pdfFields();
        const filter=field(t('convert.color'),this.mono);
        filter.className='conversion-preview-filter';
        filter.title=t('convert.filterMode');
        this.original.mountTools(filter);
        if(this.host.study){
            this.book.type='checkbox';
            this.fields.append(field(t('convert.cards.paperMode'),this.book));
        }
        this.reset();
    }
    private adjustImage(action:Operation){
        if(this.job)return;
        void this.run(action==='copy'?'imageCopy':'imageAdjust',async()=>{
            let message='';
            if(action!=='copy')await this.setImage(action,this.correction);
            else if(this.corrected&&await saveImageCopy(this.host.fs,this.source,this.corrected,this.signal)){
                try{await this.host.refresh();message=t('convert.imageSaved');}
                catch{message=t('convert.batchRefresh');}
            }
            this.reset();
            this.status.textContent=message;
        });
    }
    private async setImage(action:Exclude<Operation,'copy'>|'resume',current?:Correction){
        const result=await correctImage(this.file,this.source.name,current,action,this.signal);
        this.signal.throwIfAborted();
        if(!result)return;
        this.correction=result.correction;
        this.corrected=this.correction?result.blob:undefined;
        this.imageTools?.update(!!this.correction);
        this.original.reloadImage();
    }
    private pdfFields() {
        pdfModes(this.mode,this.options!);
        this.range.placeholder=t('convert.all');
        this.range.onchange=()=>{
            try {this.original.show(pageRange(this.range.value,this.pages.count)[0]!);}
            catch { /* The submit action reports invalid ranges. */ }
        };
        this.fields.append(field(t('convert.mode'),this.mode),field(t('convert.range',{count:this.pages.count}),this.range));
    }
    private previousMode='';
    private toggleFilter(){
        const mode=this.mode.value;
        if(this.mono.checked&&(mode==='pdf'||mode==='local')){
            this.previousMode=mode;
            this.mode.value='ocr';
        }else if(!this.mono.checked&&this.previousMode){
            if(this.previousMode!=='pdf'||!this.range.value.trim())this.mode.value=this.previousMode;
            this.previousMode='';
        }
        this.changeMode();
        this.original.previewMode(this.mono.checked);
    }
    private changeMode() {
        const full=this.mode.value==='pdf', local=this.mode.value==='local';
        this.range.disabled=full;
        if (full) this.range.value='';
        if((full||local)&&this.mono.checked){
            this.mono.checked=false;
            this.original.previewMode(this.mono.checked);
        }
        this.advice.textContent=guidance(this.mode.value,this.options);
    }
    private restart(){
        if(window.confirm(t('convert.resetTip')))this.reset();
    }
    private reset() {
        this.undos.clear();this.job=undefined;this.output=undefined;this.proof.reset();this.retry=undefined;
        this.updateTools();
        this.original.previewMode(this.mono.checked);
        this.fields.hidden=false;this.fields.disabled=false;this.mono.disabled=false;
        this.bar.hidden=true;this.status.textContent='';this.changeMode();
        const draft=this.draft?.data;
        const resume=draft?[button(t('convert.resume',{done:draft.pages.filter(([,p])=>!p.code).length,total:draft.pages.length}),
            ()=>void this.run('resume',()=>this.resume()))]:[];
        this.buttons(...resume,button(t('convert.start'),()=>{
            if(!draft||window.confirm(t('convert.draftConfirm')))void this.run('convert',()=>this.convert());
        }));
    }
    private buttons(...choices:HTMLButtonElement[]) {
        const cancel=button(t('convert.cancel'),()=>this.cancel());
        this.actions.replaceChildren(cancel,...choices);
        if(!this.output||this.output.created||!choices.length)return;
        const menu=element('details'),items=element('div');
        menu.className='conversion-more';
        items.append(button(t('convert.restart'),()=>this.restart()),this.stash,element('small',t('convert.draftTip')));
        menu.append(element('summary',t('convert.moreActions')),items);
        menu.addEventListener('focusout',e=>{if(e.relatedTarget&&!menu.contains(e.relatedTarget as Node))menu.open=false;});
        menu.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();menu.open=false;}};
        cancel.after(menu);
    }
    private async run(stage:string,task:()=>Promise<void>) {
        if(this.busy || this.signal.aborted)return;
        const started=performance.now(),meta={operation:'document.convert',operationId:this.operationId,stage};
        this.busy=true;this.updateTools();this.saving=stage==='save'||stage==='imageCopy';
        this.fields.disabled=true;this.mono.disabled=true;this.title.disabled=true;
        this.actions.replaceChildren();
        if(!this.saving)this.buttons();
        try {
            await task();
            const failed=this.job?.failed.size ?? 0;
            log.info('document.convert',{...meta,failed,result:failed?'partial':'success',durationMs:Math.round(performance.now()-started)});
        } catch (error) {
            if(this.signal.aborted)return;
            const code=stage.startsWith('image')?imageCode(error):recognitionCode(error);
            log.warn('document.convert',{...meta,code,result:'failure',durationMs:Math.round(performance.now()-started)});
            this.failure(stage,code);
        } finally {
            this.busy=this.saving=false;this.updateTools();
            this.title.disabled=!!this.output?.created;
            this.fields.disabled=!!this.job;this.mono.disabled=!!this.job;
        }
    }
    private failure(stage:string,code:string) {
        if(stage.startsWith('image')){
            this.reset();
            this.status.textContent=t(code==='limit-exceeded'?'convert.imageLimit':'convert.imageError');
            return;
        }
        if(stage==='prepare')this.buttons();
        else if(stage==='save'&&this.job?.failed.size&&!this.output?.created)this.partialButtons(this.job);
        else if(stage==='save')this.saveButtons();
        else this.reset();
        const message=stage==='resume'?'convert.draftError':this.output?.created?'convert.partial':messages[code]??'convert.error';
        this.status.textContent=t(message);
        if(code==='EEXIST')this.title.select();
        if(code==='OCR_NO_CONNECTION'||code==='OCR_FAILED')this.configButton();
    }
    private configButton() {
        this.actions.prepend(button(t('convert.config'),()=>{
            this.ready=undefined;
            void this.host.ocr.configure();
        }));
    }
    private async convert() {
        const {path,fs}=this.host;
        const pages=pageRange(this.range.value,this.pages.count);
        await Promise.all([this.book.checked?undefined:checkTarget(fs,fileTarget(path,this.title.value)),checkSource(fs,this.source)]);
        this.signal.throwIfAborted();
        this.job=this.createJob(pages,(this.mode.value||'ocr') as DocumentMode,this.mono.checked);
        await this.process();
    }
    private createJob(pages:number[],mode:DocumentMode,monochrome=false){
        const {ocr}=this.host;
        const service=async()=>{
            const target=await ocr.documentService();
            this.ready ??= target.ready();
            if (!await this.ready) throw new Error('OCR_NO_CONNECTION');
            this.signal.throwIfAborted();
            return target;
        };
        return new DocumentJob({source:this.pages,pages,mode,monochrome,
            recognize:async(image,signal)=>(await service()).recognize(image,signal,'layout'),
            upload:async signal=>(await service()).recognizePages(this.file,signal)});
    }
    private async resume(){
        const {operationId,title,page,mode,monochrome,pages,edits}=this.draft!.data!;
        await checkSource(this.host.fs,this.source);
        const list=pageRange(pages.map(([n])=>n).join(','),this.pages.count);
        const correction=this.draft!.data!.correction;
        if(this.imageTools&&(correction||this.correction))await this.setImage(correction?'resume':'reset',correction);
        const job=this.createJob(list,mode,monochrome);
        for(const [n,record] of pages)job.apply(n,await job.materialize(n,record,this.signal));
        this.operationId=operationId;this.title.value=title;this.job=job;
        this.mono.checked=!!monochrome;
        this.original.previewMode(this.mono.checked);
        this.book.checked=!!this.host.study&&!!this.draft!.data!.paper;
        for(const [n,text] of edits)if(list.includes(n))this.proof.edits.set(n,text);
        await this.present(job,page);
    }
    private updateTools(){
        if(this.imageTools){
            this.imageTools.bar.hidden=!!this.job;
            this.imageTools.bar.disabled=this.busy;
        }
        this.tools.hidden=!!this.output?.created||!this.job?.options.pages.includes(this.page);
        this.redo.disabled=this.manual.disabled=this.undo.disabled=this.busy;
        if(this.job?.skipped(this.page))this.proof.omitted(t('convert.skipped'));
        this.undo.hidden=!this.undos.has(this.page);
        if(this.retry)this.retry.disabled=[...this.proof.edits.keys()].some(i=>this.job?.failed.has(i));
    }
    private restoreActions(job:DocumentJob,page:number){
        if(job.failed.size)this.incomplete(job,performance.now());
        else{this.status.replaceChildren();this.retry=undefined;this.advice.textContent='';this.saveButtons();}
        this.original.show(page);this.updateTools();
    }
    private async present(job:DocumentJob,page:number){
        await this.review(job);
        this.restoreActions(job,page);
    }
    private async checkpoint(){
        if(this.busy||!this.job||this.output?.created)return;
        const started=performance.now();
        this.busy=this.saving=this.proof.locked=true;
        this.actions.querySelectorAll('button').forEach(b=>b.disabled=true);
        this.updateTools();
        try{
            await this.draft!.save(this.job,this.operationId,this.title.value,this.page,this.proof.edits,this.book.checked,this.correction);
            log.info('document.draft',{operationId:this.operationId,stage:'save',result:'success',durationMs:performance.now()-started});
            this.close();
        }catch{
            this.busy=this.saving=this.proof.locked=false;this.stash.disabled=false;
            this.restoreActions(this.job,this.page);
            this.advice.textContent=t('convert.draftError');
            log.warn('document.draft',{operationId:this.operationId,stage:'save',result:'failure',code:'OCR_DRAFT_FAILED',durationMs:performance.now()-started});
        }
    }
    private pageError(error:unknown,stage:string,page:number,started:number){
        const code=recognitionCode(error);
        this.advice.textContent=t('convert.pageError')+' ('+code+')';
        log.warn('document.page',{operationId:this.operationId,stage,page,result:'failure',code,durationMs:performance.now()-started});
    }
    private async reprocess(manual=false){
        const job=this.job,page=this.page,id=this.operationId;
        if(!job||this.busy||this.output?.created)return;
        const started=performance.now();
        this.busy=true;this.updateTools();
        try{
            const open=manual?(await import('./page-manual')).manualPage:(await import('./page-redo')).redoPage;
            const result=await open({id,page,job,signal:this.signal,ocr:this.host.ocr,
                text:this.proof.pages().get(page)??'',edited:this.proof.edits.has(page),asset:async name=>this.output?.figures.get(name)});
            if(result&&!this.signal.aborted){
                this.undos.set(page,{version:job.snapshot(page),edit:this.proof.edits.get(page),accepted:result.edit});
                await this.replace(job,page,result);
            }
        }catch(error){this.pageError(error,manual?'manual':'redo',page,started);}
        finally{this.busy=false;this.updateTools();}
    }
    private async undoPage(){
        const page=this.page,prior=this.undos.get(page);
        if(!prior||this.busy||!this.job||this.output?.created)return;
        if(this.proof.edits.get(page)!==prior.accepted&&!window.confirm(t('convert.undoConfirm')))return;
        const started=performance.now();
        this.busy=true;this.updateTools();
        try{
            await this.replace(this.job,page,prior);this.undos.delete(page);
        }catch(error){this.pageError(error,'undo',page,started);}
        finally{this.busy=false;this.updateTools();}
    }
    private async replace(job:DocumentJob,page:number,result:Replacement){
        const started=performance.now();
        this.proof.locked=true;
        if(result.edit===undefined)this.proof.edits.delete(page);
        else this.proof.edits.set(page,result.edit);
        job.apply(page,result.version);
        await this.present(job,page);
        log.info('document.page',{operationId:this.operationId,page,stage:result.version.method,
            result:'success',durationMs:performance.now()-started});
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
        this.original.previewMode(this.mono.checked,true);
        this.proof.show(sheets);
        this.proof.locked=false;this.updateTools();
    }
    private incomplete(job:DocumentJob,started:number) {
        const [first,code]=job.failed.entries().next().value!;
        this.original.show(first);
        this.proof.locked=false;
        const details=element('details'),summary=element('summary',t('convert.failed',{count:job.failed.size}));
        details.append(summary,element('span',t(job.options.mode==='local'?'convert.keepLocal':'convert.keep')));
        const failed=Array.from(job.failed,([page,reason])=>{
            const label=this.pdf?t('convert.page',{index:page}):this.source.name;
            const row=element('span');
            const key=this.failureHint(job,reason);
            row.append(button(label,()=>this.original.inspect(page)),' ',t(key));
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
        const save=button(t('convert.saveFile'),()=>void this.run('save',()=>this.save()));
        this.reviewActions(save,retry);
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
        retry.title=t('convert.retryTip',{count:job.pendingRequests});
        return retry;
    }
    private failureHint(job:DocumentJob,reason:string):LocaleKey {
        if(reason!=='OCR_EMPTY')return messages[reason]??'convert.error';
        if(job.options.mode==='local')return 'convert.emptyLocal';
        if(job.options.monochrome)return 'convert.emptyFilter';
        return this.pdf?'convert.emptyPage':'convert.emptyImage';
    }
    private async clearDraft(){
        try{await this.draft?.clear();}
        catch{log.warn('document.draft',{operationId:this.operationId,stage:'clear',result:'failure',code:'OCR_DRAFT_FAILED'});}
    }
    private sheets(){
        const job=this.job!;
        return Array.from(this.proof.pages(),([page,content])=>({name:this.source.name,page,content,
            blocks:job.layouts.get(page),failed:job.failed.has(page)}));
    }
    private async cards(){
        const sheets=this.sheets();
        const {showBook}=await import('./questions/dialog');
        showBook({...this.host,signal:this.signal},{monochrome:this.job?.options.monochrome,sources:[this.source],sheets,asset:async(_,name)=>this.output?.figures.get(name),
            image:i=>this.pages.image(i),done:()=>{void this.clearDraft();this.close();}});
    }
    private cardsButton(){
        if(!this.host.study||this.output?.created)return [];
        return [button(t(this.book.checked?'convert.cards.next':'convert.cards.book'),()=>void this.cards())];
    }
    private saveButtons() {
        this.proof.locked=!!this.output?.created;
        const save=button(t('convert.saveFile'),()=>void this.run('save',()=>this.save()));
        save.disabled=!this.proof.pages().size;
        if(save.disabled)this.advice.textContent=t('convert.keepAll');
        if(this.book.checked&&!save.disabled)this.advice.textContent=t('convert.cards.checkFirst');
        this.reviewActions(save);
    }
    private reviewActions(save:HTMLButtonElement,...other:HTMLButtonElement[]){
        save.title=t('convert.save');
        const cards=save.disabled?[]:this.cardsButton();
        this.buttons(...other,...(this.book.checked?[save,...cards]:[...cards,save]));
    }
    private async save() {
        const {fs,open,path}=this.host;
        this.status.textContent=t('convert.saving');
        this.proof.locked=true;
        const text=this.book.checked&&this.pdf
            ?(await import('./questions/paper')).paperMarkdown(this.sheets()):this.proof.content;
        const saved=await this.output!.save(fs,this.source,fileTarget(path,this.title.value),text,this.signal);
        await this.clearDraft();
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
