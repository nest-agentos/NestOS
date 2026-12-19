import {FILE_ICONS,t} from '@nestos/common';
import type {BrowserAction,BrowserNode,VFSNodeUI} from '@nestos/vfs-ui';

export type ConvertFile = (path:string,directory?:boolean)=>Promise<void>;
export const imagePath=(path:string)=>/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(path);

export function conversionActions(run?:ConvertFile,folderProperties?:(id:string)=>Promise<void>):BrowserAction[] {
    const actions:BrowserAction[]=[];
    const add=(id:string,label:string,accept:(node:BrowserNode)=>boolean,execute:(id:string)=>Promise<void>,menuOnly=false)=>{
        actions.push({id,label,iconHTML:id==='convert-images'?FILE_ICONS.image:undefined,
            placements:menuOnly?['menu']:['menu','content'],
            state:({target})=>{
                const visible=!!target&&!target.readOnly&&!target.disabled&&accept(target);
                return {visible,enabled:visible};
            },
            run:async({target})=>{
                if(!target)return;
                const {ensureLocaleDomain}=await import('@nestos/common');
                await ensureLocaleDomain('convert');
                await execute(target.id);
            }});
    };
    const directory=(node:BrowserNode)=>node.kind==='directory';
    if(run){
        add('convert-images',t('convert.batch'),directory,path=>run(path,true));
        add('convert-markdown',t('convert.menu'),node=>node.kind==='file'&&(imagePath(node.id)||/\.pdf$/i.test(node.id)),run);
        if(folderProperties)add('study-book',t('convert.cards.book'),node=>node.kind==='file'&&/\.md$/i.test(node.id),run,true);
    }
    if(folderProperties)add('study-properties',t('studyMeta.folder'),directory,folderProperties,true);
    return actions;
}

export function mediaHeader(container:HTMLElement, item:VFSNodeUI, buttons:HTMLButtonElement[]) {
    if (!buttons.length) return container;
    const header=document.createElement('header'), title=document.createElement('strong');
    header.className='media-viewer__header';
    title.textContent=item.id.split('/').pop()!;
    header.append(title,...buttons);
    const panel=document.createElement('div');
    panel.style.minHeight='0';
    container.style.cssText='display:flex;flex-direction:column;height:100%;min-height:0';
    container.append(header,panel);
    return panel;
}
