import {createModuleLogger,randomUUID,t} from '@nestos/common';
import {guessMimeType,pathUtils} from '@nestos/vfs-core';
import {SourcePreview} from './conversion/source-preview';
import type {Reference,ReadReference} from './reference-viewer';
import './conversion/dialog.css';
import './reference-panel.css';

const log=createModuleLogger('paper-preview');
function button(label:string,action:()=>void){
    const node=document.createElement('button');
    node.type='button';node.textContent=label;node.onclick=action;
    return node;
}
async function load(read:ReadReference,ref:Reference,signal:AbortSignal){
    const bytes=await read(ref.path,signal);
    signal.throwIfAborted();
    const blob=new Blob([bytes],{type:guessMimeType(ref.path)});
    if(!ref.pdf)return {count:1,image:async()=>blob};
    const {pdfSource}=await import('./conversion/pdf-source');
    signal.throwIfAborted();
    return pdfSource(blob,signal);
}
async function render(dialog:HTMLDialogElement,read:ReadReference,ref:Reference,signal:AbortSignal){
    const operationId=randomUUID(),started=performance.now(),status=document.createElement('p');
    dialog.append(status);status.textContent=t('convert.prepare');
    try{
        const source=await load(read,ref,signal);
        signal.throwIfAborted();
        if(ref.page>source.count)throw new Error('OCR_PAGE_RANGE');
        status.remove();
        const preview=new SourcePreview(dialog,{...source,name:i=>ref.pdf?t('convert.page',{index:i}):t('convert.original')},signal,operationId,ref.page);
        preview.previewMode(false,true);
        log.info('paper.preview',{operationId,stage:'open',result:'success',page:ref.page,durationMs:performance.now()-started});
    }catch(error){
        if(signal.aborted)return;
        const reason=error as {code?:string;message?:string};
        const code=reason.message==='OCR_PAGE_RANGE'?'OCR_PAGE_RANGE':/^E[A-Z_]+$/.test(reason.code??'')?reason.code:'OCR_PREVIEW_FAILED';
        status.textContent=t('convert.cards.originalError');
        log.warn('paper.preview',{operationId,stage:'open',result:'failure',code,durationMs:performance.now()-started});
    }
}
function resize(card:HTMLElement,handle:HTMLElement){
    handle.onpointerdown=e=>{handle.setPointerCapture(e.pointerId);};
    handle.onpointermove=e=>{
        if(!handle.hasPointerCapture(e.pointerId))return;
        const r=card.getBoundingClientRect();
        card.style.setProperty('--paper-width',Math.min(68,Math.max(32,100*(r.right-e.clientX)/r.width))+'%');
    };
}
export function openReference(read:ReadReference,ref:Reference,link:HTMLAnchorElement,life:AbortController,
    dock:boolean,pin:(value:boolean)=>void){
    const card=link.closest<HTMLElement>('article')??link.parentElement!;
    const dialog=document.createElement('dialog'),bar=document.createElement('header'),handle=document.createElement('div');
    const title=document.createElement('strong'),wide=matchMedia('(min-width: 840px)');
    const close=()=>{pin(false);life.abort();link.focus({preventScroll:true});};
    const toggle=button('',()=>{pin(!dock);present(!dock);});
    function present(split:boolean){
        if(dialog.open)dialog.close();
        dock=split&&wide.matches;card.classList.toggle('paper-split',dock);
        toggle.textContent=t(dock?'paper.float':'paper.pin');
        if(dock)dialog.show();else dialog.showModal();
    }
    dialog.className='document-conversion paper-panel';
    dialog.oncancel=e=>{e.preventDefault();close();};
    dialog.onkeydown=e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();close();}};
    dialog.ondblclick=e=>e.stopPropagation();
    title.textContent=pathUtils.basename(ref.path);dialog.setAttribute('aria-label',title.textContent);
    handle.className='paper-handle';resize(card,handle);
    bar.append(title,toggle,button(t('convert.close'),close));dialog.append(bar,handle);card.append(dialog);
    wide.addEventListener('change',()=>{if(dock&&!wide.matches)present(false);},{signal:life.signal});
    life.signal.addEventListener('abort',()=>{
        dialog.close();dialog.remove();card.classList.remove('paper-split');card.style.removeProperty('--paper-width');
    },{once:true});
    present(dock);void render(dialog,read,ref,life.signal);
}
