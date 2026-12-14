import {ACTION_ICONS,t} from '@nestos/common';
import type {MDxEditor,MDxPlugin,StudyGeneration} from '@nestos/mdxeditor';
import type {IFileSystem} from '@nestos/vfs-core';

export interface NotebookHost {fs:IFileSystem;signal:AbortSignal;generation?:StudyGeneration;open(path:string):Promise<void>}
export function bookPlugin(host:NotebookHost):MDxPlugin{
    return {name:'host:study-book',install(context){
        context.registerTitleBarButton?.({id:'study-book',icon:ACTION_ICONS.anki,title:t('convert.cards.book'),
            visibleInMenu:()=>/\.md$/i.test(context.getDocumentPath()??''),
            onClick:async({editor}:{editor:MDxEditor})=>{
                const path=context.getDocumentPath();if(!path)return;
                const state=editor.getMode()==='edit'?editor.getEditorView()?.state:undefined;
                const range=state?.selection.main;
                const text=range&&!range.empty?state!.sliceDoc(range.from,range.to):editor.getText();
                try{await (await import('./dialog')).fromNote({...host,path},text);}
                catch{context.notify(t('convert.error'),'error');}
            }});
    }};
}
