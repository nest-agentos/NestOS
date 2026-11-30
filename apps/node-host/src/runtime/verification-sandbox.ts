import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {lstat,mkdtemp,open,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

type SandboxOptions={module:string;socket?:string;signal:AbortSignal;operationId:string;expectedRevision?:string};
type Action='verificationSuite'|'verifyBatch';
type Scope={start(command:string,args:string[],settings:{cwd:string;timeoutMs:number}):Promise<{result:Promise<{outcome:string}>}>};
type TemporaryRuntime={withTemporaryScope<T>(options:{scopeId:string;signal:AbortSignal},run:(scope:Scope)=>Promise<T>):Promise<T>};
const receiptLimit=2*1024*1024;

export async function runVerificationSandbox<T>(options:SandboxOptions,action:Action,input:unknown):Promise<{value:T|undefined;revision:string}> {
    options.signal.throwIfAborted();
    const lifecycle=await temporaryRuntime();
    const directory=await mkdtemp(join(tmpdir(),'nestos-verification-'));
    const resultPath=join(directory,'result.json');
    try{
        const revision=await prepareSandbox(directory,options,action,input);
        const args=await sandboxArgs(directory,options.socket);
        const result=await lifecycle.withTemporaryScope({scopeId:options.operationId,signal:options.signal},
            async scope=>(await scope.start('/usr/bin/bwrap',args,{cwd:directory,timeoutMs:80_000})).result);
        options.signal.throwIfAborted();
        if(result.outcome==='timed-out')throw failure('BATCH_VERIFICATION_TIMED_OUT');
        if(result.outcome!=='succeeded')throw failure('BATCH_VERIFICATION_SANDBOX_UNAVAILABLE');
        return {value:await readReceipt<T>(resultPath),revision};
    }catch(error){
        const code=(error as {code?:string}).code??'';
        if(['EACCES','EPERM','ELOOP','TEMP_PROCESS_REGISTRY_PERMISSIONS'].includes(code))throw failure('BATCH_VERIFICATION_PERMISSION_DENIED');
        if(['ENOENT','TEMP_PROCESS_UNSUPPORTED','TEMP_PROCESS_CONTAINMENT_UNAVAILABLE'].includes(code))throw failure('BATCH_VERIFICATION_SANDBOX_UNAVAILABLE');
        throw error;
    }finally{await rm(directory,{recursive:true,force:true});}
}

async function temporaryRuntime():Promise<TemporaryRuntime>{
    const path=process.env.INIT_CWD
        ?pathToFileURL(join(process.env.INIT_CWD,'tools/temporary-process/node/index.mjs'))
        :new URL('../../../../tools/temporary-process/node/index.mjs',import.meta.url);
    try{const module=await import(path.href) as TemporaryRuntime;
        if(typeof module.withTemporaryScope==='function')return module;
    }catch{/* The host must supply its registered process lifecycle. */}
    throw failure('BATCH_VERIFICATION_SANDBOX_UNAVAILABLE');
}

async function prepareSandbox(directory:string,{module,expectedRevision}:SandboxOptions,action:Action,input:unknown):Promise<string>{
    const source=await open(module,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(error=>{
        if(error.code==='ENOENT')throw failure('BATCH_VERIFICATION_RUNNER_UNAVAILABLE');throw error;
    });
    let revision:string;
    try{
        const stat=await source.stat();
        if(!stat.isFile()||stat.size>2*1024*1024||(stat.mode&0o022)!==0
            ||stat.uid!==0&&stat.uid!==process.getuid?.())throw failure('BATCH_VERIFICATION_PERMISSION_DENIED');
        const contents=await source.readFile();
        revision=createHash('sha256').update(contents).digest('hex');
        if(expectedRevision&&expectedRevision!==revision)throw failure('BATCH_VERIFICATION_SUITE_CHANGED');
        await writeFile(join(directory,'case.mjs'),contents,{mode:0o400});
    }finally{await source.close();}
    await Promise.all([
        writeFile(join(directory,'request.json'),JSON.stringify({action,input}),{mode:0o400}),
        writeFile(join(directory,'result.json'),'',{mode:0o600}),
    ]);
    return revision;
}

async function sandboxArgs(directory:string,socket?:string):Promise<string[]>{
    if(socket&&!(await lstat(socket)).isSocket())throw failure('BATCH_VERIFICATION_PERMISSION_DENIED');
    const node=await realpath(process.execPath);
    return ['--unshare-user','--unshare-all','--disable-userns','--die-with-parent','--new-session','--cap-drop','ALL','--clearenv',
        '--ro-bind','/usr/lib','/usr/lib','--symlink','usr/lib','/lib',
        '--ro-bind-try','/usr/lib64','/usr/lib64','--symlink','usr/lib64','/lib64',
        '--ro-bind',node,'/bin/node','--ro-bind','/usr/bin/prlimit','/bin/prlimit',
        '--proc','/proc','--dev','/dev','--size','67108864','--tmpfs','/scratch','--setenv','TMPDIR','/scratch',
        '--ro-bind',join(directory,'case.mjs'),'/case.mjs',
        '--ro-bind',join(directory,'request.json'),'/request.json',
        '--bind',join(directory,'result.json'),'/result.json',
        ...socket?['--ro-bind',socket,'/service.sock']:[],
        '--remount-ro','/','--chdir','/scratch','--','/bin/prlimit','--fsize='+receiptLimit,'--','/bin/node','--input-type=module','--eval',worker];
}

async function readReceipt<T>(path:string):Promise<T|undefined>{
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
        if((await file.stat()).size>receiptLimit)throw failure('BATCH_VERIFICATION_SANDBOX_RECEIPT_INVALID');
        let result:{code?:string;value?:T|null};
        try{result=JSON.parse(await file.readFile('utf8'));}
        catch{throw failure('BATCH_VERIFICATION_SANDBOX_RECEIPT_INVALID');}
        if(result?.code)throw failure(['BATCH_VERIFICATION_PERMISSION_DENIED','BATCH_VERIFICATION_RUNNER_UNAVAILABLE'].includes(result.code)
            ?result.code:'BATCH_VERIFICATION_SANDBOX_EXECUTION_FAILED');
        return result?.value??undefined;
    }finally{await file.close();}
}

const worker=`
import {readFile,writeFile} from 'node:fs/promises';
process.stdout.write=process.stderr.write=()=>true;
const {action,input}=JSON.parse(await readFile('/request.json','utf8'));
const context={signal:AbortSignal.timeout(65_000),socketPath:'/service.sock'};
function codeOf(error) {
    const cause=error?.cause??error,path=cause?.path;
    const hiddenPath=cause?.code==='ENOENT'&&typeof path==='string'&&path.startsWith('/')&&!path.startsWith('/scratch/');
    if(hiddenPath||['EACCES','EPERM','EROFS','ENETUNREACH','ENETDOWN','EHOSTUNREACH','BATCH_VERIFICATION_PERMISSION_DENIED'].includes(cause?.code)
        ||cause?.code==='ECONNREFUSED'&&cause.address!=='/service.sock')return 'BATCH_VERIFICATION_PERMISSION_DENIED';
    return error?.code==='BATCH_VERIFICATION_RUNNER_UNAVAILABLE'?error.code:'BATCH_VERIFICATION_SANDBOX_EXECUTION_FAILED';
}
async function runCase(definitions,check,target) {
    const entry=definitions.find(row=>row?.id===check.id);
    if(!entry||entry.kind==='manual'||typeof entry.run!=='function')return {id:check.id,outcome:'manual',evidence:'case unavailable'};
    try{context.signal.throwIfAborted();return {...await entry.run(target,context),id:check.id};}
    catch(error){const code=codeOf(error);return {id:check.id,outcome:code==='BATCH_VERIFICATION_PERMISSION_DENIED'?'manual':'retry',code,evidence:code};}
}
async function runDefinitions(definitions,bindings) {
    if(action==='verificationSuite')return {cases:definitions.map(({id,kind})=>({id,kind})),bindings};
    const {checks,...target}=input,receipts=[];
    for(const check of checks)receipts.push(await runCase(definitions,check,target));
    return receipts;
}
try {
    const module=await import('/case.mjs');
    const run=module[action],definitions=module.verificationCases;
    if(!Array.isArray(definitions)&&typeof run!=='function'&&action==='verifyBatch')throw Object.assign(new Error(),{code:'BATCH_VERIFICATION_RUNNER_UNAVAILABLE'});
    const value=Array.isArray(definitions)?await runDefinitions(definitions,module.verificationBindings)
        :typeof run==='function'?await run(input,context):null;
    await writeFile('/result.json',JSON.stringify({value:value??null}));
} catch(error) {
    await writeFile('/result.json',JSON.stringify({code:codeOf(error)}));
}
`;
function failure(code:string):Error{return Object.assign(new Error(code),{code});}
