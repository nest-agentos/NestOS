import {t,FILE_BROWSER_ICONS} from '@nestos/common';
import type {VFSNodeUI} from '@nestos/vfs-ui';

export type ConvertFile = (path:string,directory?:boolean)=>Promise<void>;
export const imagePath=(path:string)=>/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(path);

export function conversionItem(item:VFSNodeUI, run?:ConvertFile) {
    if (!run || item.metadata?.custom?._readOnly || item.kind==='group') return;
    if (item.type==='directory') return {id:'convert-images',label:t('convert.batch'),onClick:()=>run(item.id,true)};
    if (!imagePath(item.id) && !/\.pdf$/i.test(item.id)) return;
    return {id:'convert-markdown',label:t('convert.menu'),onClick:()=>run(item.id)};
}

export function mediaHeader(container:HTMLElement, item:VFSNodeUI, convert?:ConvertFile) {
    const action=conversionItem(item,convert);
    if (!action) return container;
    const header=document.createElement('header'), title=document.createElement('strong');
    header.className='media-viewer__header';
    title.textContent=item.id.split('/').pop()!;
    const menu=document.createElement('details'), toggle=document.createElement('summary');
    toggle.innerHTML=FILE_BROWSER_ICONS.more;
    toggle.setAttribute('aria-label',t('convert.more'));
    const button=document.createElement('button');
    button.type='button';button.textContent=action.label;button.dataset.action=action.id;
    button.onclick=()=>{menu.open=false;void action.onClick();};
    menu.onkeydown=e=>{if(e.key==='Escape'){menu.open=false;toggle.focus();}};
    menu.addEventListener('focusout',e=>{if (!menu.contains(e.relatedTarget as Node|null)) menu.open=false;});
    menu.append(toggle,button);header.append(title,menu);
    const panel=document.createElement('div');
    panel.style.minHeight='0';
    container.style.cssText='display:flex;flex-direction:column;height:100%;min-height:0';
    container.append(header,panel);
    return panel;
}
