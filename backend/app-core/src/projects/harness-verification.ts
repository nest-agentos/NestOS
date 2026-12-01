import {createModuleLogger,sha256HexSync} from '@nestos/common';
import type {RuntimeVerificationRequest,RuntimeVerificationResult,RuntimeVerificationSuite} from '@nestos/app-contracts/services';
import type {HarnessClient,HarnessCommandResult,HarnessSlashCommand} from '@nestos/cells-driver';
import {failure,type PromptJournal} from '../run/prompt-bundle';
import type {ProjectRemoteMount,ProjectRemoteMountService} from './remote-mounts';

const log=createModuleLogger('project.verification');
const commandName='project:verify';
const maxOutputBytes=65536;
function requireValue(condition:unknown,code:string):asserts condition {
    if(!condition)throw failure(code);
}
function errorCode(error:unknown):string {
    const code=(error as {code?:unknown})?.code;
    return typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(code)?code:'BATCH_VERIFICATION_RUN_FAILED';
}
type Target=Omit<RuntimeVerificationRequest,'checks'>;
type Binding={profileId:string;contextId?:string;epoch:string;projectId:string;fingerprint:string};
type Ports={remote:Pick<ProjectRemoteMountService,'list'|'projectHarness'>;journal:PromptJournal};
type Provider={
    verificationSuite(target:Target):Promise<RuntimeVerificationSuite>;
    verifyBatch(request:RuntimeVerificationRequest):Promise<RuntimeVerificationResult[]>;
};

export async function withProjectHarnessVerification<T>(ports:Ports,projectId:string,target:Target,preferred:string|undefined,
    signal:AbortSignal,run:(provider:Provider|undefined)=>Promise<T>):Promise<T> {
    const started=Date.now(),operationId=target.operationId;
    const {remote,journal}=ports;
    const readRoot=()=>remote.list(projectId).find(mount=>mount.at==='/');
    const root=readRoot();
    requireValue(sameProject(root,target.project),'SERVICE_PROJECT_BINDING_CHANGED');
    const client=await remote.projectHarness(projectId,{signal,timeoutMs:10000,requireRegistered:true});
    try {
        const current=readRoot();
        requireValue(sameProject(current,target.project)&&current.mountId===root.mountId,'SERVICE_PROJECT_BINDING_CHANGED');
        const provider=await openVerifier(client,journal,projectId,target,preferred,signal);
        const result=await run(provider);
        if(provider)log.info('Project harness verification',{operationId,projectId,stage:'harness.verify',result:'success',durationMs:Date.now()-started});
        return result;
    }catch(error){
        log.warn('Project harness verification',{operationId,projectId,stage:'harness.verify',result:'failure',
            code:errorCode(error),durationMs:Date.now()-started});
        throw error;
    }finally{await client.close();}
}

function sameProject(mount:ProjectRemoteMount|undefined,target:Target['project']):mount is ProjectRemoteMount{
    return !!mount&&mount.serverId===target.serverId&&mount.serverProjectId===target.serverProjectId
        &&mount.authorization?.principalId===target.principalId&&mount.alias===target.alias&&mount.root===target.root;
}

async function openVerifier(client:HarnessClient,journal:Ports['journal'],projectId:string,target:Target,
    preferred:string|undefined,signal:AbortSignal):Promise<Provider|undefined> {
    if(!client.commandCatalog||!client.command)return;
    const connection=await client.profiles({signal,timeoutMs:10000});
    const key='project-verification-harness:'+target.operationId;
    const saved=await journal.get<Binding>(key);
    const eligible=connection.profiles.filter(row=>row.projectRuntime&&row.capabilities.create
        &&row.projectCapabilities?.sessionControl!==false&&row.workspaces.some(workspace=>workspace.id===target.project.serverProjectId));
    const profile=saved?eligible.find(row=>row.id===saved.profileId&&row.contextId===saved.contextId):
        eligible.find(row=>preferred===row.id||preferred&&row.aliases?.includes(preferred))??(!preferred?eligible[0]:undefined);
    if(!profile&&!saved)return;
    requireValue(profile,'BATCH_VERIFICATION_HARNESS_CHANGED');
    const fingerprint=sha256HexSync(JSON.stringify([target.serviceId,target.version,target.sourceCommit,target.project]));
    const binding=await journal.update<Binding>(key,old=>old??{profileId:profile.id,contextId:profile.contextId,epoch:connection.epoch,projectId,fingerprint});
    requireValue(binding.projectId===projectId&&binding.fingerprint===fingerprint&&binding.profileId===profile.id
        &&binding.contextId===profile.contextId,'BATCH_VERIFICATION_HARNESS_CHANGED');
    const native={signal,epoch:binding.epoch,timeoutMs:10000};
    const {session}=await nativeResult(journal,client,binding.profileId,operationKey(target,'session'),native,options=>
        client.create(binding.profileId,target.project.serverProjectId,options));
    const catalog=await client.commandCatalog(binding.profileId,session.id,native);
    const command=catalog.commands.find(row=>row.name===commandName&&row.kind==='action'&&row.execution==='serial'&&!row.disabled&&row.id&&row.revision);
    const commandKey=key+':command';
    if(!command){
        requireValue(!await journal.get(commandKey),'BATCH_VERIFICATION_HARNESS_CHANGED');
        requireValue(catalog.observation?.complete!==false,'BATCH_VERIFICATION_HARNESS_CATALOG_UNAVAILABLE');
        return;
    }
    const descriptor=await journal.update(commandKey,old=>old??[command.id,command.revision]);
    requireValue(JSON.stringify(descriptor)===JSON.stringify([command.id,command.revision]),'BATCH_VERIFICATION_HARNESS_CHANGED');
    return verifier(journal,client,binding,session.id,command,signal);
}

function verifier(journal:PromptJournal,client:HarnessClient,binding:Binding,sessionId:string,command:HarnessSlashCommand,signal:AbortSignal):Provider {
    return {
        verificationSuite:async request=> {
            const suite=await invoke<RuntimeVerificationSuite>(journal,client,binding,sessionId,command,request,'suite',signal);
            requireValue(typeof suite?.revision==='string'&&suite.revision.length>0&&suite.revision.length<=256,'BATCH_VERIFICATION_SUITE_INVALID');
            return suite;
        },
        verifyBatch:request=>invoke(journal,client,binding,sessionId,command,request,'batch',signal),
    };
}

async function invoke<T>(journal:PromptJournal,client:HarnessClient,binding:Binding,sessionId:string,command:HarnessSlashCommand,
    target:Target|RuntimeVerificationRequest,action:'suite'|'batch',signal:AbortSignal):Promise<T> {
    const {operationId,serviceId,version,sourceCommit,suiteRevision}=target;
    const checks=action==='batch'&&'checks' in target?target.checks.map(row=>row.id):undefined;
    const timeoutSeconds=action==='batch'&&'timeoutSeconds' in target?target.timeoutSeconds:undefined;
    const input={schema:1,action,operationId,serviceId,version,sourceCommit,suiteRevision,caseIds:checks,...(timeoutSeconds===undefined?{}:{timeoutSeconds})};
    const requestId=operationKey(target,action);
    const reply=await nativeResult(journal,client,binding.profileId,requestId,{signal,epoch:binding.epoch,timeoutMs:45000},options=>
        client.command!(binding.profileId,sessionId,commandName,JSON.stringify(input),{
            ...options,expectedCommand:{id:command.id,revision:command.revision},
        }));
    const output=await commandOutput(client,binding.profileId,reply,requestId,signal);
    let receipt:{operationId:string;serviceId:string;version:string;sourceCommit:string;suiteRevision?:string;result:T};
    try{receipt=JSON.parse(output);}catch{requireValue(false,'BATCH_VERIFICATION_RECEIPT_INVALID');}
    requireValue(receipt?.operationId===operationId&&receipt.serviceId===serviceId&&receipt.version===version
        &&receipt.sourceCommit===sourceCommit&&(action==='suite'||receipt.suiteRevision===suiteRevision)&&Object.hasOwn(receipt,'result'),'BATCH_VERIFICATION_RECEIPT_INVALID');
    return receipt.result;
}

async function commandOutput(client:HarnessClient,profileId:string,reply:HarnessCommandResult,requestId:string,signal:AbortSignal):Promise<string> {
    requireValue(reply?.status==='completed'&&!reply.failed&&!reply.turnId&&!reply.outputError,'BATCH_VERIFICATION_HARNESS_COMMAND_FAILED');
    const ref=reply.outputRef;
    if(!ref){
        requireValue(typeof reply.output==='string'&&reply.output.length<=maxOutputBytes,'BATCH_VERIFICATION_RECEIPT_INVALID');
        return reply.output;
    }
    requireValue(ref.requestId===requestId&&ref.bytes<=maxOutputBytes&&client.readCommandOutput,'BATCH_VERIFICATION_RECEIPT_INVALID');
    const page=await client.readCommandOutput(profileId,ref,{offset:0,limit:maxOutputBytes,signal,timeoutMs:10000});
    const bytes=Uint8Array.from(atob(page.data),char=>char.charCodeAt(0));
    requireValue(page.offset===0&&page.nextOffset===null&&bytes.length===ref.bytes&&sha256HexSync(bytes)===ref.sha256,
        'BATCH_VERIFICATION_RECEIPT_INVALID');
    return new TextDecoder().decode(bytes);
}

type NativeOptions={epoch:string;signal:AbortSignal;timeoutMs:number;requestId?:string};
async function nativeResult<T>(journal:PromptJournal,client:HarnessClient,profileId:string,requestId:string,options:NativeOptions,
    submit:(options:NativeOptions)=>Promise<T>):Promise<T> {
    const key=requestKey(requestId);
    let fresh=false;
    await journal.update(key,old=>{fresh=old===undefined;return old??'pending';});
    try{
        const result=fresh?await submitNative(client,profileId,requestId,options,submit):
            await readNativeResult<T>(client,profileId,requestId,options);
        await journal.update(key,()=> 'complete');
        return result;
    }catch(error){
        if((error as {outcome?:string})?.outcome==='not-committed'||errorCode(error)==='BATCH_VERIFICATION_HARNESS_NOT_STARTED')
            await journal.update(key,()=> 'complete');
        throw error;
    }
}

async function submitNative<T>(client:HarnessClient,profileId:string,requestId:string,options:NativeOptions,
    submit:(options:NativeOptions)=>Promise<T>):Promise<T>{
    try{return await submit({...options,requestId});}
    catch(error){
        if((error as {outcome?:string})?.outcome!=='unknown'||options.signal.aborted)throw error;
        return readNativeResult<T>(client,profileId,requestId,options);
    }
}

async function readNativeResult<T>(client:HarnessClient,profileId:string,requestId:string,options:NativeOptions):Promise<T> {
    const receipt=await client.operation(profileId,requestId,{...options,timeoutMs:5000}).catch(()=>{
        throw failure('BATCH_VERIFICATION_HARNESS_RESULT_UNKNOWN');
    });
    if(receipt.outcome==='committed')return receipt.result as T;
    requireValue(receipt.outcome!=='unknown','BATCH_VERIFICATION_HARNESS_RESULT_UNKNOWN');
    const code=receipt.code&&receipt.code!=='HARNESS_REQUEST_NOT_STARTED'?receipt.code:'BATCH_VERIFICATION_HARNESS_NOT_STARTED';
    throw Object.assign(failure(code),{outcome:'not-committed'});
}

const operationKey=(target:Pick<Target,'operationId'>,stage:string)=>'verify-'+stage+'-'+sha256HexSync(target.operationId);
const requestKey=(id:string)=>'project-verification-request:'+id;

export async function projectHarnessVerificationPending(journal:Pick<PromptJournal,'get'>,operationId:string):Promise<boolean>{
    const states=await Promise.all(['session','suite','batch'].map(stage=>journal.get(requestKey(operationKey({operationId},stage)))));
    return states.includes('pending');
}
