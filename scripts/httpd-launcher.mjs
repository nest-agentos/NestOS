import {spawn} from 'node:child_process';
import {accessSync} from 'node:fs';
import {readFile,writeFile,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {hostArguments,hostEnvironment,runtimePaths,runtimeLog,releaseDirectory,verifyRelease,requiredHttpAuth} from './httpd-runtime.mjs';
import {processIdentity,runningHttpd,registerHttpd,unregisterHttpd,stopHttpd,lifecycleLog} from './httpd-process.mjs';
import {readLaunch,changeLaunch,launcherAlive,requestLaunch,requestFingerprint,waitLaunch,pause,launchFailure} from './httpd-launch-state.mjs';
import {cleanHealthyRelease,pinSharedReleases,sharedReleaseLease} from './httpd-retention.mjs';
import {launchHealth} from './httpd-launch-health.mjs';
import {installProcessDiagnostics,observeChildProcess,processErrorMetadata} from './httpd-diagnostics.mjs';
const childEntry=fileURLToPath(new URL('./httpd-child.mjs',import.meta.url));
const terminal=new Set(['succeeded','rolled-back','failed']);
const observedChildren=new Map();
async function selected(releases){return JSON.parse(await readFile(path.join(releases,'current.json'),'utf8')).id;}
async function select(releases,id){const file=path.join(releases,'.current-'+randomUUID());await writeFile(file,JSON.stringify({id})+'\n',{mode:0o600});await rename(file,path.join(releases,'current.json'));}
async function updateOperation(root,id,change){return changeLaunch(root,'release',state=>state.operation?.id===id?{...state,operation:{...state.operation,...change}}:state);}
async function finish(root,id,result,code){return changeLaunch(root,'release',state=>{
    if(state.operation?.id!==id)return state;
    const operation={...state.operation,phase:result==='success'?'succeeded':code==='HTTPD_SWITCH_ROLLED_BACK'?'rolled-back':'failed'};
    const receipt={operationId:id,fingerprint:operation.fingerprint,result,code,version:state.currentRelease,finishedAt:Date.now(),
        ...(result==='success'&&['switch','start'].includes(operation.action)?{cleanupScheduled:true}:{})};
    lifecycleLog({operationId:id,stage:'launcher.operation',result,code,version:state.currentRelease,durationMs:Date.now()-operation.createdAt});
    return {...state,operation,receipts:{...state.receipts,[id]:receipt}};
});}
async function alive(record){return !!record&&(await processIdentity(record.pid,false))?.birth===record.birth;}
async function stopChild(root,releases){
    const state=await readLaunch(root,'release');if(!state.child)return;
    const observation=observedChildren.get(state.child.pid);
    const pending=state.operation&&!terminal.has(state.operation.phase)?state.operation:undefined;
    observation?.expectStop({reason:pending?.action??'shutdown',...(pending?{sourceOperationId:pending.id}:{})});
    await stopHttpd(root,'release',releases,{owned:state.child,timeoutMs:15000});
    await unregisterHttpd(root,'release',state.child);
    await changeLaunch(root,'release',current=>current.child?.birth===state.child.birth?{...current,child:undefined,
        lastChildExit:observation?.exitReceipt??current.lastChildExit}:current);
    observedChildren.delete(state.child.pid);
}
async function startChild(root,releases,id,args){
    const directory=releaseDirectory(releases,id);verifyRelease(directory);const entry=path.join(directory,'server/main.js');
    const file=runtimePaths('release').runtime,output=runtimeLog(file),banner=`HTTP mode: release\nVersion: ${id}\nRuntime log: ${file}\n`;
    console.log(banner);output.write(Buffer.from(banner));
    const serviceId=(await readLaunch(root,'release')).serviceId,operationId=randomUUID();
    const child=spawn(process.execPath,[childEntry,entry,...hostArguments('release',args)],{cwd:directory,detached:true,stdio:['inherit','pipe','pipe','ipc'],env:{...hostEnvironment(),NESTOS_HTTPD_LOG_DIR:path.dirname(file),NESTOS_HTTPD_SERVICE_ID:serviceId,NESTOS_HTTPD_PROCESS_ID:operationId,INIT_CWD:root,NESTOS_HTTPD_MODE:'release',NESTOS_HTTPD_VERSION:id}});
    observedChildren.set(child.pid,observeChildProcess(child,{role:'server',mode:'release',version:id,serviceId,operationId}));
    child.stdout.on('data',chunk=>{output.write(chunk);process.stdout.write(chunk);});child.stderr.on('data',chunk=>{output.write(chunk);process.stderr.write(chunk);});
    child.once('close',()=>output.close());
    try{const record=await registerHttpd(root,'release',child.pid,entry,args);
        await changeLaunch(root,'release',state=>({...state,child:record,childRelease:id,healthyAt:undefined}));child.send('start');return record;
    }catch(error){child.kill('SIGTERM');throw error;}
}
async function healthy(root,id,probe,timeoutMs){
    const deadline=Date.now()+timeoutMs;
    do{const state=await readLaunch(root,'release');if(state.desiredState==='stopped'||!await alive(state.child))return false;
        if(await probe(id))return true;await pause(300);
    }while(Date.now()<deadline);return false;
}
function previousLauncherExit(state){
    if(!state?.launcher)return state?.lastLauncherExit;
    const event={time:new Date().toISOString(),operationId:randomUUID(),pid:state.launcher.pid,observerPid:process.pid,role:'launcher',mode:'release',
        serviceId:state.serviceId,version:state.currentRelease,stage:'launcher.previous-exit',result:'unknown',code:'HTTPD_LAUNCHER_EXIT_UNOBSERVED',
        ...(state.launcherStartedAt?{elapsedSinceStartMs:Date.now()-state.launcherStartedAt}:{})};
    lifecycleLog(event);return event;
}
async function releaseLauncher(root,identity,diagnostics,error){
    const event={time:new Date().toISOString(),pid:process.pid,role:'launcher',stage:'launcher.stop',result:error?'failure':'success',
        code:error?'HTTPD_LAUNCHER_FAILED':'HTTPD_LAUNCHER_STOPPED',...(error?processErrorMetadata(error):{})};
    const receipt=diagnostics.log(event);
    await changeLaunch(root,'release',old=>old.launcher?.birth===identity.birth?{...old,launcher:undefined,
        lastLauncherExit:{...receipt,version:old.currentRelease,serviceId:old.serviceId}}:old);
}
async function switchRelease(root,releases,operation,probe,timeoutMs){
    let state=await readLaunch(root,'release');const rollback=operation.phase==='rollback';
    const target=rollback?operation.previous:operation.target;
    pinSharedReleases(root,releases,[target,operation.previous]);verifyRelease(releaseDirectory(releases,target));
    if(['queued','stopping'].includes(operation.phase)||state.childRelease!==target||!await alive(state.child)){
        await updateOperation(root,operation.id,{phase:rollback?'rollback':'stopping'});await stopChild(root,releases);
        state=await readLaunch(root,'release');if(state.desiredState==='stopped'||state.operation.id!==operation.id)return;
        await updateOperation(root,operation.id,{phase:rollback?'rollback':'checking'});await startChild(root,releases,target,state.args);
    }
    if(await healthy(root,target,probe,timeoutMs)){
        state=await readLaunch(root,'release');if(state.desiredState==='stopped'||state.operation.id!==operation.id)return;
        await select(releases,target);await changeLaunch(root,'release',old=>({...old,currentRelease:target,restarts:0,healthyAt:Date.now()}));
        await finish(root,operation.id,rollback?'failure':'success',rollback?'HTTPD_SWITCH_ROLLED_BACK':undefined);
        if(!rollback)void cleanHealthyRelease(root,releases,target,operation.id);
        return;
    }
    if((await readLaunch(root,'release')).desiredState==='stopped')return;
    if(!rollback&&operation.previous&&operation.previous!==target){await updateOperation(root,operation.id,{phase:'rollback'});return;}
    await stopChild(root,releases);await changeLaunch(root,'release',old=>({...old,desiredState:'stopped'}));await finish(root,operation.id,'failure','HTTPD_HEALTH_FAILED');
}
async function coldLaunchState(root,releases,old,identity,{version,id,expectedState}) {
    if (!/^[\w-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(expectedState)) throw launchFailure('HTTPD_OPERATION_INVALID');
    if (requestFingerprint(old ?? null) !== expectedState) throw launchFailure('HTTPD_VERSION_CHANGED');
    if (old?.operation && !terminal.has(old.operation.phase)) throw launchFailure('HTTPD_SWITCH_PENDING');
    if ((await runningHttpd(root,'release',releases)).length) throw launchFailure('HTTPD_ALREADY_RUNNING');
    verifyRelease(releaseDirectory(releases,version));
    const args = old?.args ?? [];
    launchHealth(root,args,'release');
    return {...old,schema:1,root:path.resolve(root),mode:'release',serviceId:old?.serviceId??'httpd-'+randomUUID(),
        args,desiredState:'running',launcher:identity,launcherStartedAt:Date.now(),lastLauncherExit:previousLauncherExit(old),
        receipts:old?.receipts??{},restarts:0,healthyAt:undefined,
        operation:{id,action:'start',target:version,fingerprint:requestFingerprint({version,expectedState}),phase:'queued',createdAt:Date.now()}};
}
export async function runLauncher(root,releases,args,cold){
    const releaseLease=sharedReleaseLease(root,releases);
    try{return await superviseReleases(root,releases,args,cold);}finally{releaseLease();}
}
async function claimLauncher(root,releases,args,cold){
    const identity=await processIdentity(process.pid,false);
    identity.httpAuthProtocol=requiredHttpAuth;
    await changeLaunch(root,'release',async old=>{
        if(await launcherAlive(old))throw launchFailure('HTTPD_ALREADY_RUNNING');
        if(cold)return coldLaunchState(root,releases,old,identity,cold);
        const hosts=await runningHttpd(root,'release',releases);if(hosts.some(host=>host.birth!==old?.child?.birth))throw launchFailure('HTTPD_ALREADY_RUNNING');
        const fresh=old?.desiredState!=='running'&&(!old?.operation||terminal.has(old.operation.phase));
        if(fresh&&old?.restarts)lifecycleLog({operationId:randomUUID(),stage:'launcher.retry.reset',result:'success',previousRestarts:old.restarts,durationMs:0});
        return {...old,schema:1,root:path.resolve(root),mode:'release',serviceId:old?.serviceId??'httpd-'+randomUUID(),args:old?.operation&&!terminal.has(old.operation.phase)?old.args:args,
            desiredState:old?.operation&&!terminal.has(old.operation.phase)?old.desiredState:'running',currentRelease:old?.desiredState==='running'?old.currentRelease:await selected(releases),
            lastLauncherExit:previousLauncherExit(old),launcher:identity,launcherStartedAt:Date.now(),receipts:old?.receipts??{},restarts:fresh?0:old?.restarts??0,healthyAt:fresh?undefined:old?.healthyAt};
    });
    return identity;
}
async function superviseReleases(root,releases,args,cold){
    const identity=await claimLauncher(root,releases,args,cold);
    const initial=await readLaunch(root,'release'),diagnostics=installProcessDiagnostics({role:'launcher',mode:'release',version:initial.currentRelease,serviceId:initial.serviceId});
    let failure;
    const stop=signal=>{diagnostics.signal(signal);void changeLaunch(root,'release',old=>({...old,desiredState:'stopped'})).catch(error=>diagnostics.log({stage:'launcher.stop',result:'failure',code:'HTTPD_STOP_INTENT_FAILED',...processErrorMetadata(error)}));};
    process.on('SIGTERM',stop);process.on('SIGINT',stop);
    try{const probe=launchHealth(root,initial.args,'release');
        if(initial.desiredState==='running'&&(!initial.operation||terminal.has(initial.operation.phase))&&await alive(initial.child)){
            pinSharedReleases(root,releases,[initial.childRelease]);
            verifyRelease(releaseDirectory(releases,initial.childRelease));
            if(await probe(initial.childRelease))await cleanHealthyRelease(root,releases,initial.childRelease);
        }
        await loop(root,releases,probe,diagnostics);}
    catch(error){
        failure=error;
        if(error.code==='HTTPD_AUTH_PROTOCOL_REQUIRED'){
            await stopChild(root,releases);
            await changeLaunch(root,'release',state=>({...state,desiredState:'stopped'}));
        }
        throw error;
    }
    finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);await releaseLauncher(root,identity,diagnostics,failure);}
}
async function restartChild(root,releases,state,probe){
    pinSharedReleases(root,releases,[state.currentRelease]);
    const observed=state.child&&observedChildren.get(state.child.pid);
    let lastChildExit=observed?.exitReceipt??state.lastChildExit;
    if(state.child){
        if(!observed){lastChildExit={time:new Date().toISOString(),operationId:state.child.instanceId,pid:state.child.pid,observerPid:process.pid,
            version:state.childRelease,serviceId:state.serviceId,stage:'launcher.child-missing',result:'unknown',code:'HTTPD_CHILD_EXIT_UNOBSERVED'};lifecycleLog(lastChildExit);}
        await unregisterHttpd(root,'release',state.child);observedChildren.delete(state.child.pid);
    }
    if(state.restarts>=3){await changeLaunch(root,'release',old=>({...old,desiredState:'stopped',lastChildExit}));
        throw Object.assign(launchFailure('HTTPD_RESTART_LIMIT'),{message:'HTTPD_RESTART_LIMIT: Three automatic startup attempts failed. Inspect the runtime log, fix the startup error, then run pnpm httpd again.'});}
    const operationId=randomUUID(),started=Date.now(),delayMs=state.restarts?Math.min(8000,1000*2**state.restarts):0;
    lifecycleLog({operationId,serviceId:state.serviceId,version:state.currentRelease,stage:'launcher.restart',result:'started',attempt:state.restarts+1,delayMs,durationMs:0});
    if(delayMs)await pause(delayMs);
    await changeLaunch(root,'release',old=>({...old,restarts:old.restarts+1,lastChildExit}));
    await startChild(root,releases,state.currentRelease,state.args);
    const good=await healthy(root,state.currentRelease,probe,probe.timeoutMs??120000);
    lifecycleLog({operationId,serviceId:state.serviceId,version:state.currentRelease,stage:'launcher.health',result:good?'success':'failure',
        code:good?undefined:'HTTPD_HEALTH_FAILED',attempt:state.restarts+1,durationMs:Date.now()-started});
    if(!good){await stopChild(root,releases);return;}
    await changeLaunch(root,'release',old=>({...old,healthyAt:Date.now()}));
    void cleanHealthyRelease(root,releases,state.currentRelease,operationId);
}
async function loop(root,releases,probe,diagnostics){
    while(true){
        const state=await readLaunch(root,'release');
        diagnostics.update({version:state.currentRelease});
        if(state.desiredState==='stopped'){await stopChild(root,releases);pinSharedReleases(root,releases,[]);if(state.operation?.action==='stop')await finish(root,state.operation.id,'success');return;}
        if(state.operation&&!terminal.has(state.operation.phase)){
            await runOperation(root,releases,state.operation,probe);
            continue;
        }
        if(!await alive(state.child)){
            await restartChild(root,releases,state,probe);
        }else if(state.healthyAt&&Date.now()-state.healthyAt>30000&&state.restarts)await changeLaunch(root,'release',old=>({...old,restarts:0}));
        await pause(200);
    }
}
async function runOperation(root,releases,operation,probe){
    try{await switchRelease(root,releases,operation,probe,probe.timeoutMs??120000);}
    catch(error){
        const current=await readLaunch(root,'release'),code=error.code??'HTTPD_SWITCH_FAILED';
        if(current.operation?.id!==operation.id)return;
        if(operation.previous&&operation.phase!=='rollback'&&(!await alive(current.child)||current.childRelease!==operation.previous)){
            await updateOperation(root,operation.id,{phase:'rollback',code});return;
        }
        if(operation.action==='start'||operation.phase==='rollback'){
            await stopChild(root,releases);
            await changeLaunch(root,'release',old=>old.operation?.id===operation.id?{...old,desiredState:'stopped'}:old);
        }
        const blocked=operation.phase==='rollback'&&code==='HTTPD_AUTH_PROTOCOL_REQUIRED';
        await finish(root,operation.id,'failure',blocked?'HTTPD_ROLLBACK_AUTH_PROTOCOL_REQUIRED':code);
    }
}
export async function launcherCommand(root,releases,command,args){
    const value=flag=>{const i=args.indexOf(flag);return i<0?undefined:args[i+1];};
    const state=await readLaunch(root,'release');
    if(command==='status'){console.log(JSON.stringify({serviceId:state?.serviceId,launcherRunning:await launcherAlive(state),desiredState:state?.desiredState,currentRelease:state?.currentRelease,child:state?.child?.pid,
        lastChildExit:state?.lastChildExit,lastLauncherExit:state?.lastLauncherExit,operation:state?.operation,receipt:state?.receipts?.[state?.operation?.id]}));return;}
    if(command==='start')return runLauncher(root,releases,args);
    const timeoutMs=Number(value('--timeout-ms')??(command==='stop'?15000:90000));if(!Number.isSafeInteger(timeoutMs)||timeoutMs<0||timeoutMs>300000)throw launchFailure('HTTPD_INVALID_STOP_TIMEOUT');
    if(!await launcherAlive(state)){
        if(command==='switch')throw launchFailure('HTTPD_LAUNCHER_NOT_RUNNING');
        if(command==='restart'&&state?.operation&&!terminal.has(state.operation.phase))return runLauncher(root,releases,state.args);
        const hosts=await runningHttpd(root,'release',releases),previous=hosts[0];
        if(command==='restart'&&previous){
            const previousId=path.relative(releases,previous.entry).split(path.sep)[0],target=await selected(releases);
            verifyRelease(releaseDirectory(releases,target));
            await changeLaunch(root,'release',old=>({...old,schema:1,root:path.resolve(root),mode:'release',serviceId:old?.serviceId??'httpd-'+randomUUID(),args:previous.args,desiredState:'running',currentRelease:previousId,receipts:old?.receipts??{},restarts:0}));
            const seeded=await readLaunch(root,'release');await requestLaunch(root,'release',{operationId:randomUUID(),action:'switch',targetRelease:target,expectedCurrent:previousId,serviceId:seeded.serviceId});
        }
        if(command==='stop'&&state){
            const operationId=value('--operation-id')??randomUUID();
            await requestLaunch(root,'release',{operationId,action:'stop',serviceId:state.serviceId});
            await stopHttpd(root,'release',releases,{timeoutMs,force:args.includes('--force')});
            await finish(root,operationId,'success');return;
        }
        await stopHttpd(root,'release',releases,{timeoutMs,force:args.includes('--force')});
        if(command==='restart')return runLauncher(root,releases,previous?.args??[]);return;
    }
    return activeCommand({root,releases,command,args,state,value,timeoutMs});
}
async function activeCommand({root,releases,command,args,state,value,timeoutMs}){
    if(command!=='stop'){
        if(state.launcher.httpAuthProtocol!==requiredHttpAuth)throw launchFailure('HTTPD_LAUNCHER_UPGRADE_REQUIRED');
        launchHealth(root,state.args,'release');
    }
    const target=command==='stop'?undefined:command==='switch'?args[0]:await selected(releases);if(target)verifyRelease(releaseDirectory(releases,target));
    const operationId=value('--operation-id')??randomUUID();if(!/^[\w-]{1,128}$/.test(operationId))throw launchFailure('HTTPD_OPERATION_INVALID');
    await requestLaunch(root,'release',{operationId,action:command==='stop'?'stop':'switch',targetRelease:target,expectedCurrent:value('--expected-current')??state.currentRelease,serviceId:value('--service-id')??state.serviceId},
        target?current=>{
            if(current.launcher?.httpAuthProtocol!==requiredHttpAuth)throw launchFailure('HTTPD_LAUNCHER_UPGRADE_REQUIRED');
            accessSync(path.join(releaseDirectory(releases,target),'server/main.js'));
        }:undefined);
    if(command==='switch' && args.includes('--enqueue-only'))return;
    if(args.includes('--force'))await stopHttpd(root,'release',releases,{timeoutMs,force:true});
    const receipt=await waitLaunch(root,'release',operationId,timeoutMs);
    // Launchers started before retention support return the original receipt format.
    if(target&&!receipt.cleanupScheduled&&await launchHealth(root,state.args,'release')(target)){
        await cleanHealthyRelease(root,releases,target,operationId);
    }
}
