import {t} from '@nestos/common';
import type {VFSNodeUI} from '@nestos/vfs-ui';

export type ConvertFile = (path:string,directory?:boolean)=>Promise<void>;
export const imagePath=(path:string)=>/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(path);

export function conversionItem(item:VFSNodeUI, run?:ConvertFile) {
    if (!run || item.metadata?.custom?._readOnly || item.kind==='group') return;
    if (item.type==='directory') return {id:'convert-images',label:t('convert.batch'),onClick:()=>run(item.id,true)};
    if (!imagePath(item.id) && !/\.pdf$/i.test(item.id)) return;
    return {id:'convert-markdown',label:t('convert.menu'),onClick:()=>run(item.id)};
}

export function mediaHeader(container:HTMLElement, item:VFSNodeUI, convert?:ConvertFile,upload?:HTMLButtonElement) {
    const action=conversionItem(item,convert);
    if (!action&&!upload) return container;
    const header=document.createElement('header'), title=document.createElement('strong');
    header.className='media-viewer__header';
    title.textContent=item.id.split('/').pop()!;
    header.append(title);
    if(upload)header.append(upload);
    if(action){
        const button=document.createElement('button');
        button.type='button';button.textContent=action.label;button.dataset.action=action.id;
        button.onclick=()=>void action.onClick();
        header.append(button);
    }
    const panel=document.createElement('div');
    panel.style.minHeight='0';
    container.style.cssText='display:flex;flex-direction:column;height:100%;min-height:0';
    container.append(header,panel);
    return panel;
}
