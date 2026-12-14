import {createModuleLogger,randomUUID,sha256HexSync,t} from '@nestos/common';
import {resolveChatModelForTier} from '@nestos/kernel-adapters/contracts';
import {guessMimeType} from '@nestos/vfs-core';
import {SessionCommand,type RootTargetCatalog} from '@nestos/llm-session/contracts';
import type {ApplicationBackend,ApplicationServices} from '@nestos/app-contracts/services';
import type {EditorFactory} from '@nestos/ui-common-adapter';
import type {StudyHost} from '@nestos/mdxeditor';
import type {AppUI} from '../types';
import {admit} from './document-chat';
import {recoverGenerationResult} from './generation-result-recovery';
import './tutor-session.css';

export type Assets=ReturnType<NonNullable<StudyHost['assets']>>;
export interface TutorHost {prepareCatalogs?():Promise<void>;services:ApplicationServices;prepare?:AppUI['prepareChatSubmission'];editor():EditorFactory}
const missing=()=>Object.assign(new Error(),{code:'TUTOR_IMAGE_MISSING'});
async function image(ref:string,index:number,assets:Assets,signal:AbortSignal){
    if(!assets||/^(?:[a-z][a-z0-9+.-]*:|\/|\\)/i.test(ref)||ref.split('/').includes('..'))throw missing();
    const name=ref.slice(7);
    if(ref.startsWith('@asset/')&&/[\\/]/.test(name))throw missing();
    const result=ref.startsWith('@asset/')?{data:await assets.read(name),mimeType:guessMimeType(name)}:
        await assets.readDocumentImage?.(ref,signal);
    signal.throwIfAborted();
    if(!result?.data?.byteLength||!/^image\/(png|jpeg|webp|gif|bmp|avif)$/i.test(result.mimeType))throw missing();
    const file=new File([result.data],'figure-'+(index+1)+'.'+result.mimeType.split('/')[1],{type:result.mimeType});
    return {file,digest:sha256HexSync(result.data)};
}
export async function figures(refs:string[],assets:Assets,signal:AbortSignal){
    try{return await Promise.all(refs.map((ref,i)=>image(ref,i,assets,signal)));}
    catch{signal.throwIfAborted();throw missing();}
}
export async function visionTarget({prepareCatalogs,services:{agentService}}:TutorHost){
    await prepareCatalogs?.();
    const connection=await agentService.getDefaultConnection('chat');
    if(connection&&connection.enabled!==false){
        const provider=agentService.getProvider(connection.providerId);
        for(const tier of ['standard','optimal','fast'] as const){
            const model=resolveChatModelForTier(connection,provider,tier);
            if(model?.supportsVision&&provider?.enabled!==false)return {connectionId:connection.id,modelName:model.id};
        }
    }
    throw Object.assign(new Error(),{code:'TUTOR_VISION_REQUIRED'});
}
export async function sendFigures(host:TutorHost,backend:ApplicationBackend,sessionId:string,id:string,text:string,
    files:File[],signal:AbortSignal,model:Awaited<ReturnType<typeof visionTarget>>){
    const {services,prepare}=host;
    if(!prepare)throw missing();
    const catalog=await services.commandBus.execute<RootTargetCatalog>(SessionCommand.ListTargets);
    const choice=catalog.entries.find(e=>e.target.kind==='agent'&&e.target.id==='default'&&!e.input);
    if(!choice)throw new Error('TUTOR_TARGET');
    const assets=await services.sessionRepository.openAttachments(sessionId);
    try{
        const request=await prepare({commands:services.commandBus,agents:services.agentService,choice,files,assets,signal,request:{
            expectedSessionId:sessionId,expectedBranch:'main',target:choice.target,expectedTarget:{...choice.target},
            source:{kind:'composer',text:text.replaceAll('@{','@ {'),attachments:[],values:{}},
            overrides:{...model,executionMode:'chat',webSearchEnabled:false,includeConversationHistory:false},
            submission:{id,source:{kind:'conversation',ownerId:sessionId,id}}}});
        signal.throwIfAborted();
        if(request.attachments?.length!==files.length)throw missing();
        await admit(request,services,backend);
    }finally{await assets.dispose();}
    return recoverGenerationResult(backend,sessionId,id,signal,()=>false);
}
export function showTutor(host:TutorHost,id:string,url:string,signal:AbortSignal){
    const existing=document.querySelector<HTMLDialogElement>('dialog.tutor-session');
    if(existing)existing.close();
    const dialog=document.createElement('dialog'),bar=document.createElement('header'),body=document.createElement('div');
    const title=document.createElement('strong'),actions=document.createElement('div');
    const full=document.createElement('a'),close=document.createElement('button'),life=new AbortController();
    const wide=typeof matchMedia==='function'?matchMedia('(min-width: 900px)'):{matches:false,addEventListener:()=>{}};
    dialog.className='tutor-session';dialog.setAttribute('aria-label',t('tutor.chat'));
    title.textContent=t('tutor.tabExplain');
    full.href=url;full.textContent=t('tutor.open');full.target='_blank';full.rel='noopener';
    close.type='button';close.textContent=t('convert.close');close.onclick=()=>dialog.close();
    actions.className='tutor-session__actions';actions.append(full,close);
    bar.append(title,actions);dialog.append(bar,body);document.body.append(dialog);
    const present=()=>{
        if(dialog.open)dialog.close();
        const dock=wide.matches;
        dialog.classList.toggle('tutor-session--docked',dock);
        if(dock)dialog.show();else dialog.showModal();
    };
    wide.addEventListener('change',present,{signal:life.signal});
    signal.addEventListener('abort',()=>dialog.close(),{once:true,signal:life.signal});
    dialog.onclose=()=>{if(!dialog.isConnected)return;life.abort();dialog.remove();};
    present();
    void mount(host,id,body,life.signal);
}
async function mount(host:TutorHost,id:string,body:HTMLElement,signal:AbortSignal){
    const operationId=randomUUID(),started=performance.now(),log=createModuleLogger('question-tutor');
    const assets=await host.services.sessionRepository.openAttachments(id).catch(()=>undefined);
    try{
        signal.throwIfAborted();
        if(!assets)throw missing();
        const editor=await host.editor()(body,{target:{kind:'session',sessionId:id,branch:'main'},assets,signal});
        log.info('tutor',{operationId,stage:'chat',result:'success',durationMs:performance.now()-started});
        if(!signal.aborted)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        await editor.destroy();
    }catch{
        if(!signal.aborted)body.textContent=t('tutor.failed');
        log.warn('tutor',{operationId,stage:'chat',result:'failure',code:signal.aborted?'CANCELLED':'TUTOR_OPEN_FAILED',durationMs:performance.now()-started});
    }finally{await assets?.dispose();}
}
