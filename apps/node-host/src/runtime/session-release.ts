import type {RuntimeServiceControl, RuntimeServiceProject, ServiceSwitchRequest, SessionRelease} from '@nestos/app-contracts/services';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

type Authorize = (project:RuntimeServiceProject) => Promise<string>;
const failure = (code:string) => Object.assign(new Error(code), {code});
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function run(root:string, signal:AbortSignal, command:string, args:string[], code:string, serviceId?:string) {
    signal.throwIfAborted();
    return new Promise<string>((resolve,reject) => {
        const env = {...process.env, NESTOS_HTTPD_ENQUEUE_ONLY:'1', NESTOS_HTTPD_SERVICE_ID:serviceId};
        const child = spawn(command,args,{cwd:root,env,detached:true,stdio:['ignore','pipe','ignore']});
        let output = '';
        const cancel = () => {
            try { if(child.pid) process.kill(-child.pid,'SIGKILL'); }
            catch { /* The process group already exited. */ }
        };
        signal.addEventListener('abort',cancel,{once:true});
        child.stdout.setEncoding('utf8').on('data',chunk => {output=(output+chunk).slice(-16384);});
        child.on('error',()=>reject(failure(code)));
        child.on('close',status=>{
            signal.removeEventListener('abort',cancel);
            if(signal.aborted || status!==0) reject(failure(signal.aborted?'RELEASE_CANCELLED':code));
            else resolve(output.trim());
        });
    });
}

async function source(root:string,signal:AbortSignal) {
    const git = (...args:string[]) => run(root,signal,'git',args,'RELEASE_GIT_FAILED');
    await git('ls-files','--error-unmatch','scripts/build.sh','scripts/verify.sh','scripts/deploy.sh');
    const commit = await git('rev-parse','HEAD');
    if(!/^[a-f0-9]{40,64}$/.test(commit) || await git('status','--porcelain')) throw failure('RELEASE_SOURCE_DIRTY');
    return commit;
}

function receipt(output:string,operation:string) {
    for(const line of output.split('\n').reverse()) {
        try {
            const value=JSON.parse(line);
            if(value?.operation===operation && value.result==='success' && typeof value.version==='string'
                && /^[\w.-]+$/.test(value.version)) return value;
        } catch { /* Ignore non-receipt build output. */ }
    }
    throw failure('RELEASE_RECEIPT_INVALID');
}

async function build(root:string,signal:AbortSignal,control:RuntimeServiceControl,request:Omit<ServiceSwitchRequest,'targetVersion'>) {
    const sourceVersion=await source(root,signal);
    const result=receipt(await run(root,signal,'bash',['scripts/build.sh'],'RELEASE_BUILD_FAILED'),'httpd.build');
    if(!control.verifyArtifact || !/^[0-9a-f]{64}$/.test(result.evidence?.sha256)) throw failure('RELEASE_RECEIPT_INVALID');
    const version:string=result.version;
    await control.verifyArtifact({...request,version,sourceVersion,sha256:result.evidence.sha256});
    const verified=receipt(await run(root,signal,'bash',['scripts/verify.sh',version],'RELEASE_VERIFY_FAILED'),'httpd.verify');
    if(verified.version!==version || await source(root,signal)!==sourceVersion) throw failure('RELEASE_SOURCE_CHANGED');
    return {...request,targetVersion:version};
}

async function readRequest(file:string):Promise<ServiceSwitchRequest|undefined> {
    try { return JSON.parse(await readFile(file,'utf8')); }
    catch(error) {
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw failure('RELEASE_RECORD_INVALID');
    }
}

export function sessionRelease(control:RuntimeServiceControl,authorize:Authorize,
    directory=path.join(homedir(),'.config/nestos/session-releases')):SessionRelease {
    const record=(project:RuntimeServiceProject,id:string)=>path.join(directory,digest([project,id]));
    const inspect=async(request:ServiceSwitchRequest)=>{
        const {state,code}=await control.inspect(request,{submitted:true});
        return {state,code,targetVersion:request.targetVersion,operationId:request.operationId};
    };
    return {
        available:async project=>!!await authorize(project),
        async status(project,id) {
            await authorize(project);
            const request=await readRequest(record(project,id));
            return request?inspect(request):{state:'missing'};
        },
        async deploy(project,id,operationId,signal,revalidate) {
            const root=await authorize(project), file=record(project,id);
            const {id:serviceId,version:expectedVersion}=await control.describe();
            const stored=path.join(directory,digest([project,id,operationId]));
            const existing=await readRequest(stored);
            if(existing)return inspect(existing);
            const request=await build(root,signal,control,{project,operationId,serviceId,expectedVersion});
            await revalidate();
            if(await authorize(project)!==root)throw failure('SERVICE_PROJECT_BINDING_CHANGED');
            await enqueue(root,signal,request,directory,stored,file);
            return inspect(request);
        },
    };
}

async function enqueue(root:string,signal:AbortSignal,request:ServiceSwitchRequest,directory:string,stored:string,file:string){
    const {targetVersion,operationId,expectedVersion,serviceId}=request;
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(stored,JSON.stringify(request),{flag:'wx',mode:0o600});
    await writeFile(stored+'.latest',JSON.stringify(request),{mode:0o600});
    await rename(stored+'.latest',file);
    await run(root,signal,'bash',['scripts/deploy.sh',targetVersion,operationId,expectedVersion],'RELEASE_SUBMIT_FAILED',serviceId);
}
