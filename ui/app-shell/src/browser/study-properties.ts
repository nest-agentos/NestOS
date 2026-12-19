import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {studyFolder,saveStudyFolder,registerStudyDocument} from '@nestos/mdx-adapter';
import {studyMetadata, studyProperties, splitTags, type MDxEditor, type StudyMetadata} from '@nestos/mdxeditor';
import {readFrontMatter, writeStudyMetadata} from '@nestos/mdxeditor/study';
import {pathUtils,type IFileSystem} from '@nestos/vfs-core';
import './study-properties.css';

const log=createModuleLogger('study-properties');
interface Scope {fs:IFileSystem;signal:AbortSignal}
type Folder=Awaited<ReturnType<typeof studyFolder>>;
interface Options {
    mode:'folder'|'document'|'book';name:string;signal:AbortSignal;
    current:StudyMetadata;defaults:Promise<StudyMetadata>;
    save(value:StudyMetadata):Promise<void>;
}
const field=(key:string,label:string)=>{
    const input=document.createElement('input');
    input.name=key;input.autocomplete='off';
    const holder=document.createElement('label');
    holder.append(label,input);
    return {holder,input};
};
const error=(code:string)=>Object.assign(new Error(code),{code});
function failure(value:unknown,stage:string){
    const raw=(value as {code?:string})?.code;
    const code=raw&&/^[A-Z][A-Z_0-9]{1,62}$/.test(raw)?raw:'STUDY_PROPERTIES_FAILED';
    const message=code==='FRONT_MATTER_INVALID'?'studyMeta.invalid':code.endsWith('_CHANGED')?'studyMeta.changed'
        :stage==='read'?'studyMeta.load':'studyMeta.failure';
    return {code,label:t(message)};
}
function values(form:HTMLFormElement,mode:Options['mode']):StudyMetadata{
    const data=new FormData(form),result:StudyMetadata={};
    for(const key of [...studyProperties,'type'] as const){
        const value=String(data.get(key)??'').trim();if(value)result[key]=value;
    }
    const tags=splitTags(String(data.get('tags')??''));
    if(tags.length)result.tags=tags;
    if(mode==='document')result.enabled=data.has('enabled');
    return result;
}
function fields(options:Options,grid:HTMLElement,defaults:StudyMetadata){
    const {current,mode}=options;
    for(const key of studyProperties){
        const {holder,input}=field(key,key==='subject'?t('studyMeta.subject'):t(`convert.cards.${key}`));
        input.value=current[key]??'';input.placeholder=defaults[key]??'';
        grid.append(holder);
    }
    if(mode!=='folder'){
        const {holder,input}=field('type',t('studyMeta.type'));
        input.value=current.type??'';input.placeholder=t('convert.cards.bookTitle');grid.append(holder);
    }
    const {holder,input}=field('tags',t('studyMeta.tags'));
    input.value=current.tags?.join(', ')??'';input.placeholder=t('studyMeta.tagsHint');
    if(defaults.tags?.length){
        const note=document.createElement('small');note.textContent=defaults.tags.join(' · ');holder.append(note);
    }
    grid.append(holder);
    if(mode==='document'){
        const enable=field('enabled',t('studyMeta.enabled'));
        enable.input.type='checkbox';enable.input.checked=current.enabled!==false;
        enable.holder.title=t('studyMeta.off');grid.prepend(enable.holder);
    }
}
function build(options:Options){
    const dialog=document.createElement('dialog'),form=document.createElement('form');
    const title=document.createElement('h2'),name=document.createElement('small'),grid=document.createElement('fieldset');
    const status=document.createElement('output'),actions=document.createElement('footer');
    const cancel=document.createElement('button'),submit=document.createElement('button');
    dialog.className='study-properties';
    title.textContent=t(options.mode==='folder'?'studyMeta.folder':'studyMeta.title');
    dialog.setAttribute('aria-label',title.textContent);name.textContent=options.name;
    status.textContent=t('studyMeta.loading');cancel.textContent=t('studyMeta.cancel');
    cancel.type='button';submit.type='submit';submit.disabled=true;
    submit.textContent=t(options.mode==='book'?'studyMeta.apply':'studyMeta.save');
    actions.append(cancel,submit);form.append(title,name,grid,status,actions);dialog.append(form);
    const close=()=>{options.signal.removeEventListener('abort',close);dialog.close();dialog.remove();};
    options.signal.addEventListener('abort',close,{once:true});
    cancel.onclick=close;dialog.oncancel=e=>{e.preventDefault();if(!cancel.disabled)close();};
    document.body.append(dialog);dialog.showModal();
    return {dialog,form,grid,status,cancel,submit,close};
}
export async function studyPropertiesDialog(options:Options){
    if(options.signal.aborted)return;
    const {dialog,form,grid,status,cancel,submit,close}=build(options);
    const meta={operation:'study.properties',operationId:randomUUID()};
    const run=async(stage:string,task:()=>Promise<void>)=>{
        const started=performance.now();
        try{
            await task();log.info(meta.operation,{...meta,stage,result:'success',durationMs:Math.round(performance.now()-started)});
        }catch(cause){
            const {label,code}=failure(cause,stage);
            status.textContent=label;
            log.warn(meta.operation,{...meta,stage,result:'failure',code,durationMs:Math.round(performance.now()-started)});
        }
    };
    await run('read',async()=>{
        const defaults=await options.defaults;
        if(!dialog.open)return;
        fields(options,grid,defaults);submit.disabled=false;
        status.textContent=t('studyMeta.inherit')+(options.mode==='document'?' '+t('studyMeta.off'):'');
        grid.querySelector('input:not([type=checkbox])')?.scrollIntoView({block:'nearest'});
    });
    form.onsubmit=e=>{
        e.preventDefault();if(submit.disabled)return;
        const next=values(form,options.mode);
        grid.disabled=submit.disabled=cancel.disabled=true;
        void run('save',async()=>{await options.save(next);close();})
            .finally(()=>{grid.disabled=submit.disabled=cancel.disabled=false;});
    };
}
export async function folderProperties(host:Scope,path:string){
    let initial:Folder|undefined;
    const current:StudyMetadata={};
    const defaults=studyFolder(host.fs,path,host.signal).then(data=>{
        initial=data;Object.assign(current,data.own);return data.inherited;
    });
    await studyPropertiesDialog({mode:'folder',signal:host.signal,name:path,current,defaults,
        save:meta=>saveStudyFolder(host.fs,initial!,meta,host.signal)});
}
async function saveDocument(editor:MDxEditor,original:string,next:string){
    const before=readFrontMatter(original),after=readFrontMatter(next);
    const body=after.body;
    if(!original.endsWith(body))throw error('DOCUMENT_CHANGED');
    const prefix=before.prefix||original.slice(0,original.length-body.length);
    if(next!==original&&!editor.applySourceEdit(0,prefix.length,after.prefix,original))throw error('DOCUMENT_CHANGED');
    await editor.save();
    if(editor.getText()!==next)throw error('DOCUMENT_CHANGED');
}
interface DocumentScope {signal:AbortSignal;defaults():Promise<StudyMetadata>;registered(path:string,text:string):Promise<void>}
export function documentProperties(host:Scope,editor:MDxEditor,path:string,getPath:()=>string|undefined){
    return editStudyProperties({signal:host.signal,
        defaults:async()=>(await studyFolder(host.fs,pathUtils.dirname(path),host.signal)).effective,
        registered:id=>registerStudyDocument(host.fs,id)},editor,path,getPath);
}
export async function editStudyProperties(host:DocumentScope,editor:MDxEditor,path:string,getPath:()=>string|undefined){
    let original=editor.getText();
    const front=readFrontMatter(original),current=studyMetadata(front.attributes.study);
    const defaults=async()=>{
        if(front.error||('study' in front.attributes&&!current))throw error('FRONT_MATTER_INVALID');
        return host.defaults();
    };
    await studyPropertiesDialog({mode:'document',name:path,signal:host.signal,current:current??{},defaults:defaults(),
        save:async meta=>{
            if(getPath()!==path||editor.getText()!==original)throw error('DOCUMENT_CHANGED');
            const next=writeStudyMetadata(original,meta);
            try{await saveDocument(editor,original,next);}
            finally{if(editor.getText()===next)original=next;}
            if(getPath()!==path)throw error('DOCUMENT_CHANGED');
            await host.registered(path,next);
            await editor.activate();
        }});
}
