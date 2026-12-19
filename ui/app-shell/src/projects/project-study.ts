import {studyExplanationKey,studyStartKey} from '@nestos/mdxeditor';
import {referenceViewer} from '../browser/reference-viewer';
import {bindOriginals} from '../browser/conversion/questions/entry';
import {ACTION_ICONS,getLocale,sha256HexSync,t} from '@nestos/common';
import {folderBrowserPath,projectRelativePath,workspacePath} from '@nestos/app-contracts';
import type {ProjectFileAccess,ProjectService} from '@nestos/app-contracts/services';
import type {MDxAdapterOptions} from '@nestos/mdx-adapter';
import {createAssetProvider} from '@nestos/mdx-adapter';
import {type StudyHost, type StudyDocument, type StudyDraft, type MDxPlugin, type MDxEditor} from '@nestos/mdxeditor';
import {FSError} from '@nestos/vfs-core';
import {decodeEditorFileText} from '../browser/file-text';
import {ProjectStudyStore,studyCandidate,type StudyStorage} from './project-study-store';
import {PROJECT_EDITOR_MAX_BYTES} from './large-file-preview';

export interface ProjectStudyContext {
    bindExplanation?:StudyHost['bindExplanation'];
    projects:ProjectService;files?:ProjectFileAccess;storage:StudyStorage;signal:AbortSignal;
    create?(parentPath:string,name:string,content:string):Promise<string>;
    open(path:string):Promise<void>;
    edit?(path:string,cardId:string):Promise<void>;
}
interface Source {
    bindSources:StudyHost["bindSources"];
    read(path:string):Promise<string>;
    assets:NonNullable<StudyHost['assets']>;
    dispose?():Promise<void>;
}
async function source(ctx:ProjectStudyContext,folder:string,signal:AbortSignal):Promise<Source>{
    const files=ctx.files,route=(id:string)=>folderBrowserPath(folder)+'/@files'+projectRelativePath(id);
    if(files)return {
        bindSources:referenceViewer((id,signal)=>files.readBytes(route(id),{signal})),
        read:async id=>{
            const data=await files.read(route(id),signal);
            if(data.kind!=='text')throw new FSError('EINVAL','Expected Markdown');
            return data.content;
        },
        assets:id=>({read:name=>files.readAsset(route(id),name,signal),
            readDocumentImage:(reference,child)=>files.readImage(route(id),reference,child)}),
    };
    const owner=await ctx.projects.openWorkspace(folder);
    return {
        bindSources:referenceViewer(owner.fs),
        read:async id=>{
            const node=await owner.fs.driver.getNode(id,{signal});
            if(!node||node.type!=='file')throw new FSError('ENOENT','Document missing');
            if((node.size??0)>PROJECT_EDITOR_MAX_BYTES)throw new FSError('EFBIG','Document too large');
            const bytes=await owner.fs.driver.readContent(id,{encoding:'binary',signal});
            const result=decodeEditorFileText(id,bytes,node.mimeType);
            if(!result)throw new FSError('EINVAL','Expected Markdown');
            return result.content;
        },
        assets:id=>createAssetProvider(owner.fs,()=>id),dispose:()=>owner.dispose(),
    };
}
function libraryHost(store:ProjectStudyStore,files:Source,open:(id:string)=>Promise<void>):StudyHost{
    const prepared=new Map<string,StudyDocument>();
    const read=async(id:string)=>{
        const content=await files.read(id);
        return {content,revision:sha256HexSync(content)};
    };
    return {store:path=>store.store(path),assets:files.assets,bindSources:files.bindSources,open,locale:getLocale(),
        async list(){
            prepared.clear();
            const paths=await store.paths();
            for(let i=0;i<paths.length;i+=6)await Promise.all(paths.slice(i,i+6).map(async path=>{
                try{prepared.set(path,await read(path));}
                catch(e){if((e as {code?:string}).code!=='ENOENT')throw e;}
            }));
            return paths.filter(id=>prepared.has(id)).map(id=>({id,kind:'document',title:projectRelativePath(id).slice(1)}));
        },
        async read(id){
            const first=prepared.get(id);
            prepared.delete(id);
            return first??read(id);
        }};
}
function dialogFrame(title:string){
    const dialog=document.createElement('dialog'),label=document.createElement('strong');
    const header=document.createElement('header'),close=document.createElement('button'),mount=document.createElement('div');
    dialog.className='project-study';label.textContent=title;
    dialog.setAttribute('aria-label',title);close.type='button';close.textContent=t('studyMeta.close');
    header.append(label,close);dialog.append(header,mount);
    return {dialog,close,mount};
}
export class ProjectStudy {
    private stores=new Map<string,ProjectStudyStore>();
    constructor(private ctx:ProjectStudyContext){}
    private store(id:string){
        if(!this.stores.has(id))this.stores.set(id,new ProjectStudyStore(id,this.ctx.storage));
        return this.stores.get(id)!;
    }
    private creation(id:string,changed:()=>void){
        const receipts=new Map<string,{signature:string;path:string}>();
        const save=async(draft:StudyDraft)=>{
            const name=/\.(md|markdown|mdx|mind)$/i.test(draft.title)?draft.title:draft.title+'.md';
            if(/^[.]|[\\/]/.test(name))throw new FSError('EINVAL',t('editor.studyInvalidName'));
            const path=workspacePath('/'+name);
            const signature=sha256HexSync(JSON.stringify([path,draft.content]));
            const {readStudyMetadata,writeStudyMetadata}=await import('@nestos/mdxeditor/study');
            const meta=readStudyMetadata(draft.content);
            const content=meta||studyCandidate(draft.content)?draft.content:writeStudyMetadata(draft.content,{type:'cloze'});
            const project=await this.ctx.projects.get(id),parent=folderBrowserPath(project.path)+'/@files';
            let receipt=receipts.get(draft.operationId);
            if(receipt&&receipt.signature!==signature)throw new FSError('EEXIST',t('editor.studyAlreadyCreated'));
            if(!receipt){
                this.ctx.signal.throwIfAborted();
                const result=await this.ctx.create!(parent,name,content);
                if(result!==parent+'/'+name)throw new FSError('EIO','Invalid file creation receipt');
                receipt={signature,path};
                receipts.set(draft.operationId,receipt);
            }
            await this.store(id).track(receipt.path,content);
            changed();receipts.delete(draft.operationId);
            return {label:name};
        };
        return {label:t('editor.studyCreate'),documents:{save}};
    }
    private enableEditing(host:StudyHost,id:string,dismiss:()=>void){
        let notify:Parameters<NonNullable<StudyHost['watch']>>[0]|undefined;
        if(this.ctx.edit)host.editCard=async(file,cardId)=>{
            const latest=await this.ctx.projects.get(id);
            await this.ctx.edit!(folderBrowserPath(latest.path)+'/@files'+projectRelativePath(file),cardId);
            dismiss();
        };
        host.watch=listener=>{notify=listener;return ()=>{notify=undefined;};};
        host.creation=this.creation(id,()=>notify?.({type:'sources'}));
    }
    async show(id:string,path?:string,autoStart=false){
        const {projects,signal}=this.ctx;
        const [project,{StudyView}]=await Promise.all([
            projects.get(id),import('@nestos/mdxeditor/study'),import('./project-study.css'),
        ]);
        signal.throwIfAborted();
        const {dialog,close,mount}=dialogFrame((project.displayName??project.name)+' · '+t('studyMeta.library'));
        const lifetime=new AbortController(),files=await source(this.ctx,project.path,lifetime.signal);
        if(signal.aborted){await files.dispose?.();return;}
        const dismiss=()=>{dialog.close();dialog.remove();};
        const host=libraryHost(this.store(id),files,async file=>{
            const latest=await projects.get(id);
            await this.ctx.open(folderBrowserPath(latest.path)+'/@files'+projectRelativePath(file));
            dismiss();
        });
        host.bindExplanation=this.ctx.bindExplanation;
        if(this.ctx.create&&projects.workspaceAccess(project)==='rw')this.enableEditing(host,id,dismiss);
        document.body.append(dialog);dialog.showModal();
        const view=new StudyView(mount,host);
        dialog.onclose=()=>{
            signal.removeEventListener('abort',dismiss);lifetime.abort();dialog.remove();
            void view.destroy().finally(()=>files.dispose?.());
        };
        signal.addEventListener('abort',dismiss,{once:true});close.onclick=dismiss;
        if(path)await view.selectDocument(path,autoStart);
    }
    editor(id:string,options:MDxAdapterOptions):MDxAdapterOptions{
        if(options.target?.kind!=='file'||options.contentFormat!=='markdown')return options;
        const path=options.target.path,store=this.store(id),initial=options.initialContent??'';
        const save=options.hostContext?.saveContent;
        let tracked=studyCandidate(initial);
        if(tracked)void store.track(path,initial).catch(()=>{});
        const plugins=[...(options.plugins??[]),this.actions(id,store,options)];
        plugins.push('cloze:cloze');
        return {...options,plugins,studyStore:path=>store.store(path,()=>tracked),
            hostContext:save?{...options.hostContext!,saveContent:async (file,text)=>{
                await save(file,text);
                if(tracked||studyCandidate(text)){
                    tracked=true;
                    await store.track(file,text).catch(()=>{});
                }
            }}:options.hostContext};
    }
    private actions(id:string,store:ProjectStudyStore,options:MDxAdapterOptions):MDxPlugin{
        const signal=options.signal??this.ctx.signal;
        return {name:'host:project-study',install:context=>{
            if(this.ctx.bindExplanation)context.provide(studyExplanationKey,this.ctx.bindExplanation);
            context.provide(studyStartKey,async()=>{
                const editor=context.pluginManager.editorInstance as MDxEditor|undefined;
                try{await editor?.flushPendingSave();await this.show(id,context.getDocumentPath(),true);}
                catch{context.notify(t('studyMeta.load'),'error');}
            });
            const files=this.ctx.files;
            const release=files&&bindOriginals(async(path,active)=>{
                const project=await this.ctx.projects.get(id);
                active.throwIfAborted();
                return files.readBytes(folderBrowserPath(project.path)+'/@files'+projectRelativePath(path),{signal:active});
            },context);
            context.registerTitleBarButton?.({id:'study',icon:ACTION_ICONS.anki,title:t('editor.study'),
                onClick:async({editor}:{editor:MDxEditor})=>{
                    try{await editor.flushPendingSave();await this.show(id,context.getDocumentPath());}
                    catch{context.notify(t('studyMeta.load'),'error');}
                }});
            if(!options.readOnly)context.registerTitleBarButton?.({id:'study-properties',icon:ACTION_ICONS.info,title:t('studyMeta.title'),
                onClick:async({editor}:{editor:MDxEditor})=>{
                    const path=context.getDocumentPath();if(!path)return;
                    const {editStudyProperties}=await import('../browser/study-properties');
                    await editStudyProperties({signal,defaults:async()=>({}),registered:(p,text)=>store.track(p,text)},editor,path,()=>context.getDocumentPath());
                }});
            return release;
        }};
    }
}
