import {pathUtils,type IFileSystem} from '@nestos/vfs-core';
import {t} from '@nestos/common';

export type ReadReference=(path:string,signal:AbortSignal)=>Promise<ArrayBuffer>;
export interface Reference {path:string;page:number;pdf:boolean}
export function localReference(document:string,href:string):Reference|undefined{
    const match=/^(?:\.\/)?([^/?#\\]+\.(pdf|png|jpe?g|webp|bmp|gif|avif))(?:#page=([1-9]\d{0,5}))?$/i.exec(href);
    if(!match)return;
    let name;
    try{name=decodeURIComponent(match[1]!);}catch{return;}
    if(/[/:\\\x00-\x1f]/.test(name))return;
    return {path:pathUtils.join(pathUtils.dirname(document),name),page:Number(match[3]??1),pdf:match[2]!.toLowerCase()==='pdf'};
}

export function referenceViewer(source:IFileSystem|ReadReference){
    const read:ReadReference=typeof source==='function'?source:(path,signal)=>source.driver.readContent(path,{encoding:'binary',signal});
    let pinned=false,active:AbortController|undefined;
    return (root:HTMLElement,document:string,signal:AbortSignal)=>{
        const links=Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'));
        const show=(link:HTMLAnchorElement,ref:Reference,dock:boolean)=>{
            active?.abort();
            const life=active=new AbortController();
            signal.addEventListener('abort',()=>life.abort(),{once:true,signal:life.signal});
            void import('./reference-panel').then(({openReference})=>{
                if(!life.signal.aborted&&link.isConnected)openReference(read,ref,link,life,dock,v=>pinned=v);
            }).catch(()=>{link.title=t('convert.previewError');});
        };
        let first=true;
        for(const link of links){
            const href=link.getAttribute('href')!;
            const ref=localReference(document,href);
            if(!ref)continue;
            const details=link.closest('details');
            link.title=link.textContent??'';
            link.textContent=ref.pdf?t('paper.view',{page:ref.page}):t('convert.original');
            link.addEventListener('click',event=>{
                if(event.ctrlKey||event.metaKey||event.shiftKey)return;
                event.preventDefault();show(link,ref,pinned);
            },{signal});
            if(first)follow(link,ref,details,signal,show,()=>pinned,()=>active?.abort());
            first=false;
        }
    };
}
function follow(link:HTMLAnchorElement,ref:Reference,details:HTMLDetailsElement|null,signal:AbortSignal,
    show:(link:HTMLAnchorElement,ref:Reference,dock:boolean)=>void,pinned:()=>boolean,close:()=>void){
    const reveal=()=>{if(pinned()&&window.innerWidth>=840)show(link,ref,true);};
    if(!details){reveal();return;}
    details.addEventListener('toggle',()=>{
        if(details.open)reveal();
        else if(details.closest('.paper-split'))close();
    },{signal});
}
