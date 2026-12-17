import {studyExplanationKey,studyStartKey} from '@nestos/mdxeditor/render';
import {referenceViewer,type ReadReference} from '../../reference-viewer';
import {ACTION_ICONS,t} from '@nestos/common';
import type {MDxEditor,MDxPlugin,StudyGeneration} from '@nestos/mdxeditor';
import type {IFileSystem} from '@nestos/vfs-core';

export interface NotebookHost {bindExplanation?:import('@nestos/mdxeditor').StudyHost['bindExplanation'];fs:IFileSystem;signal:AbortSignal;generation?:StudyGeneration;study?(path:string):Promise<void>;open(path:string):Promise<void>}
export function bookPlugin(host:NotebookHost):MDxPlugin{
    return {name:'host:study-book',install(context){
        if(host.bindExplanation)context.provide(studyExplanationKey,host.bindExplanation);
        if(host.study)context.provide(studyStartKey,async()=>{
            const editor=context.pluginManager.editorInstance as MDxEditor|undefined;
            const path=context.getDocumentPath();if(!path)return;
            try{await editor?.flushPendingSave();await host.study!(path);}
            catch{context.notify(t('studyMeta.load'),'error');}
        });
        const release=bindOriginals(host.fs,context);
        if(host.study)context.registerTitleBarButton?.({id:'study',icon:ACTION_ICONS.anki,title:t('editor.study'),
            visibleInMenu:()=>/\.(md|markdown|mind|mdx)$/i.test(context.getDocumentPath()??''),
            onClick:async({editor}:{editor:MDxEditor})=>{
                const path=context.getDocumentPath();if(!path)return;
                try{await editor.flushPendingSave();await host.study!(path);}
                catch{context.notify(t('studyMeta.load'),'error');}
            }});
        context.registerTitleBarButton?.({id:'study-properties',icon:ACTION_ICONS.info,title:t('studyMeta.title'),
            visibleInMenu:()=>/\.(md|markdown|mind|mdx)$/i.test(context.getDocumentPath()??''),
            onClick:async({editor}:{editor:MDxEditor})=>{
                const path=context.getDocumentPath();
                if(!path||editor.config.readOnly)return;
                await (await import('../../study-properties')).documentProperties(host,editor,path,()=>context.getDocumentPath());
            }});
        context.registerTitleBarButton?.({id:'study-book',icon:ACTION_ICONS.promptList,title:t('convert.cards.book'),
            visibleInMenu:()=>/\.md$/i.test(context.getDocumentPath()??''),
            onClick:async({editor}:{editor:MDxEditor})=>{
                const path=context.getDocumentPath();if(!path)return;
                const state=editor.getMode()==='edit'?editor.getEditorView()?.state:undefined;
                const range=state?.selection.main;
                const text=range&&!range.empty?state!.sliceDoc(range.from,range.to):editor.getText();
                try{await (await import('./dialog')).fromNote({...host,path},text);}
                catch{context.notify(t('convert.error'),'error');}
            }});
        return release;
    }};
}

export function bindOriginals(source:IFileSystem|ReadReference,context:Parameters<MDxPlugin['install']>[0]){
    const bind=referenceViewer(source);
    let life=new AbortController();
    const off=context.on('domUpdated',({element}:{element:HTMLElement})=>{
        life.abort();life=new AbortController();
        const path=context.getDocumentPath();
        if(path)element.querySelectorAll<HTMLElement>('.mdx-question .mdx-solution .mdx-question-source').forEach(node=>bind(node,path,life.signal));
    });
    return ()=>{off();life.abort();};
}
