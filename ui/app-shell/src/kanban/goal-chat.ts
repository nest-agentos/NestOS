import {resolveBrowserTarget,remoteSessionPath} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {randomUUID} from '@nestos/common';
import {createFileSystemView} from '@nestos/vfs-core';
import {conversationLifetime} from '../projects/conversation-lifetime';
import type {PageHost} from '../workspaces/page-entry';

type Remote=Extract<ReturnType<typeof resolveBrowserTarget>,{kind:'remote'}>;
async function remoteChat(host:PageHost,el:HTMLElement,target:Remote,signal:AbortSignal){
    const {projects}=host.services,{profileId,nativeSessionId,folder,archived}=target;
    if(!nativeSessionId||!profileId||!projects.remoteMounts)throw Error('REMOTE_SESSION_MISSING');
    const project=await projects.forFolder(folder);
    if(!project||project.path!==folder)throw Error('PROJECT_NOT_FOUND');
    signal.throwIfAborted();
    const controls=conversationLifetime(await projects.remoteMounts.projectConversation(project.project.id,
        profileId,nativeSessionId,{signal,timeoutMs:8000},archived));
    try{
        signal.throwIfAborted();
        const [,draft]=await Promise.all([controls.read({includeUsage:false,
            ...(profileId==='codex'&&{historyWindow:'compact' as const})}),controls.readComposerDraft?.()]);
        signal.throwIfAborted();
        const editor=await host.createChatFactory!()(el,{signal,conversation:controls,readOnly:archived,
            conversationInitial:{deferredMetadata:true,issues:{},draft},
            conversationSource:{kind:controls.kind,label:profileId},
            conversationPath:id=>remoteSessionPath(folder,profileId,id,archived)});
        return async()=>{try{await editor.destroy();}finally{await controls.close();}};
    }catch(error){await controls.close();throw error;}
}

export async function mountChat(host:PageHost,el:HTMLElement,path:string,signal:AbortSignal,branch?:string){
    signal.throwIfAborted();
    const route=resolveBrowserTarget(path.startsWith('/')?path:'/'+path);
    if(route.kind==='remote')return remoteChat(host,el,route,signal);
    if(route.kind!=='session')throw Error('SESSION_REQUIRED');
    const id=route.sessionId,prepared=await host.backend.openSessionView(id);
    let assets:ReturnType<typeof createFileSystemView>|undefined;
    const release=async()=>{try{await assets?.dispose();}finally{await prepared.dispose();}};
    try{
        signal.throwIfAborted();
        const {manifest,project,context:files}=prepared;
        const root=project?.project.id===SUPERADMIN_PROJECT_ID;
        const current=branch??manifest.currentBranch??'main';
        const readOnly=prepared.workspaceReadOnly||root||!!manifest.archivedAt||current!==(manifest.currentBranch??'main');
        assets=createFileSystemView({viewId:'kanban-attachments:'+randomUUID(),
            mounts:[{mountId:'attachments',at:'/',root:'/attachments',fs:files.fs,access:readOnly?'ro':'rw'}]});
        const initialData=await prepared.activate(current);
        signal.throwIfAborted();
        const editor=await host.createChatFactory!()(el,{signal,initialData,files,assets,title:manifest.title,readOnly,
            target:{kind:'session',sessionId:id,branch:current},
            resolveSubmission:project&&!readOnly?()=>host.services.projects.drafts.submissionForSession(project.project.id,id):undefined});
        return async()=>{try{await editor.destroy();}finally{await release();}};
    }catch(error){await release();throw error;}
}
