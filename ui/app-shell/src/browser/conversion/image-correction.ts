import {createModuleLogger,getLocale,randomUUID,t} from '@nestos/common';
import {pathUtils,type FSNode,type IFileSystem} from '@nestos/vfs-core';
import type {DocumentDewarpMode,DocumentEnhanceMode,ImageResizePolicy,ImageSpec,ImageProcessor,ImageSource} from '@nestos/image-parser';
import {checkSource,checkTarget} from './files';


const log=createModuleLogger('conversion-image');
export interface Correction {spec:ImageSpec;resize:ImageResizePolicy;enhance?:DocumentEnhanceMode;dewarp?:DocumentDewarpMode}
export type Operation='left'|'right'|'scan'|'reset'|'copy';
type Result={blob:Blob;correction?:Correction};
const limits={maxInputBytes:32*1024*1024,maxOutputPixels:24_000_000};
const original:Correction={spec:{version:1,selection:{kind:'none'}},resize:{mode:'original'}};

function control(text:string,run:()=>void){
    const button=document.createElement('button');
    button.type='button';button.textContent=text;button.onclick=run;
    return button;
}

function iconControl(label:string,pathD:string,run:()=>void){
    const button=document.createElement('button');
    button.type='button';button.className='conversion-image-icon';
    button.title=label;button.setAttribute('aria-label',label);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','16');svg.setAttribute('height','16');
    svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','2');
    svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',pathD);svg.append(path);button.append(svg);
    button.onclick=run;
    return button;
}

export function correctionTools(run:(action:Operation)=>void){
    const bar=document.createElement('fieldset');
    bar.className='conversion-image-tools';
    const reset=control(t('convert.imageReset'),()=>run('reset'));
    const copy=control(t('convert.imageCopy'),()=>run('copy'));
    bar.append(
        iconControl(t('convert.rotateLeft'),'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',()=>run('left')),
        iconControl(t('convert.rotateRight'),'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',()=>run('right')),
        control(t('convert.imageScan'),()=>run('scan')),reset,copy);
    reset.disabled=copy.disabled=true;
    return {bar,update:(changed:boolean)=>{reset.disabled=copy.disabled=!changed;}};
}

export async function correctImage(file:Blob,name:string,current:Correction=original,
    action:Exclude<Operation,'copy'>|'resume',signal:AbortSignal):Promise<Result|undefined>{
    if(action==='reset')return {blob:file};
    const {createImageProcessor,createBlobSource,rotateImageSpec}=await import('@nestos/image-parser');
    signal.throwIfAborted();
    const processor=createImageProcessor(),source=createBlobSource(file,{name,id:randomUUID(),revision:'1'});
    try{
        if(action==='scan')return await editPage(source,processor,current,signal);
        const spec=action==='resume'?current.spec:rotateImageSpec(current.spec,action);
        const output=await processor.process(source,spec,{signal,limits,resize:current.resize,enhance:current.enhance,dewarp:current.dewarp});
        return {blob:output.blob,correction:output.changed?{...current,spec}:undefined};
    }finally{await processor.dispose();}
}

async function editPage(source:ImageSource,processor:ImageProcessor,current:Correction,signal:AbortSignal){
    const [{createImageEditor}]=await Promise.all([import('@nestos/image-parser/ui'),import('@nestos/image-parser/style.css')]);
    signal.throwIfAborted();
    const {dialog,mount,status,footer}=scanDialog();
    let resize=current.resize;
    const editor=createImageEditor(mount,{processor,limits,resize,enhance:current.enhance,dewarp:current.dewarp,
        locale:getLocale(),onResize:value=>{resize=value;},
        items:[{original:source,id:source.id,revision:1,spec:current.spec}]});
    document.body.append(dialog);
    const close=()=>dialog.close();
    signal.addEventListener('abort',close,{once:true});
    let result:Result|undefined;
    const done=control(t('convert.imageApply'),()=>void apply());
    async function apply(){
        done.disabled=true;
        try{
            const [item]=await editor.prepare({signal});
            if(item)result={blob:item.output.blob,correction:item.output.changed?{spec:item.spec,resize,enhance:item.enhance,dewarp:item.dewarp}:undefined};
            close();
        }catch{status.textContent=t('convert.imageError');done.disabled=false;}
    }
    footer.append(control(t('convert.cancel'),close),done);
    try{
        await new Promise<void>(resolve=>{dialog.onclose=()=>resolve();dialog.showModal();});
        return result;
    }finally{signal.removeEventListener('abort',close);dialog.remove();await editor.destroy();}
}

export async function saveImageCopy(fs:IFileSystem,source:FSNode,blob:Blob,signal:AbortSignal){
    const operationId=randomUUID(),parentPath=pathUtils.dirname(source.path);
    const suffix=blob.type==='image/jpeg'?'jpg':blob.type==='image/png'?'png':'webp';
    const initialName=pathUtils.basename(source.path).replace(/\.[^.]+$/,'')+'-'+t('convert.imageSuffix')+'.'+suffix;
    const hint=document.createElement('small');hint.textContent=t('convert.imageCopyHint');
    const {showNameDialog}=await import('../../files/project-dialog');
    let saved=false;
    await showNameDialog(t('convert.imageCopy'),t('project.newFileName'),signal,async name=>{
        const started=performance.now(),meta={operation:'document.image',operationId,stage:'copy'};
        try{
            if(!/^[^./\\\x00-\x1f][^/\\\x00-\x1f]*$/.test(name)||!name.toLowerCase().endsWith('.'+suffix))
                throw Error('OCR_FILENAME');
            const target=pathUtils.join(parentPath,name);
            const [content]=await Promise.all([blob.arrayBuffer(),checkSource(fs,source),checkTarget(fs,target)]);
            signal.throwIfAborted();
            const receipt=await fs.driver.createFile({parentPath,name,content,overwrite:false,signal});
            if(receipt.path!==target)throw Error('OCR_TARGET_CHANGED');
            saved=true;
            log.info('document.image',{...meta,result:'success',durationMs:performance.now()-started});
        }catch(error){
            const code=imageCode(error);
            log.warn('document.image',{...meta,result:'failure',code,durationMs:performance.now()-started});
            throw Error(t(code==='EEXIST'?'convert.conflict':code==='OCR_SOURCE_CHANGED'?'convert.changed':
                code==='OCR_FILENAME'?'convert.imageName':'convert.imageSaveError')+' · '+code);
        }
    },hint,{initialName,lockWhileSaving:true,confirmLabel:t('convert.saveFile')});
    return saved;
}

export function imageCode(error:unknown){
    const cause=error as {code?:string;message?:string};
    const code=cause?.code??cause?.message??'';
    return /^(?:E[A-Z0-9_]+|OCR_[A-Z_]+|limit-exceeded|invalid-selection|unsupported-format|encode-failed|decode-failed)$/.test(code)
        ?code:'OCR_IMAGE_FAILED';
}

function scanDialog(){
    const dialog=document.createElement('dialog'),mount=document.createElement('div'),status=document.createElement('p');
    dialog.className='conversion-scan';dialog.setAttribute('aria-label',t('convert.imageScan'));
    status.setAttribute('role','status');
    const footer=document.createElement('footer');
    dialog.append(mount,status,footer);

    return {dialog,mount,status,footer};
}
