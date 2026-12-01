import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {changeLaunch,readLaunch,readLaunchReceipt,requestLaunch,requestFingerprint,waitLaunch} from '../httpd-launch-state.mjs';

test('records an independently verified running release and preserves idempotency',async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'httpd-running-release-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const old=process.env.NESTOS_HTTPD_CONTROL_DIR;
    process.env.NESTOS_HTTPD_CONTROL_DIR=path.join(root,'launchers');
    t.after(()=>{if(old===undefined)delete process.env.NESTOS_HTTPD_CONTROL_DIR;else process.env.NESTOS_HTTPD_CONTROL_DIR=old;});
    await changeLaunch(root,'release',()=>({schema:1,root,mode:'release',desiredState:'running',serviceId:'test',args:[],currentRelease:'current'}));
    const request={operationId:'accept-existing',action:'switch',targetRelease:'current',expectedCurrent:'current',serviceId:'test'};
    await requestLaunch(root,'release',request,undefined,async()=>true);
    const saved=await readLaunch(root,'release');
    assert.equal(saved.receipts[request.operationId].alreadyRunning,true);
    assert.equal(saved.receipts[request.operationId].version,'current');
    assert.equal(saved.operation,undefined);
    await requestLaunch(root,'release',request,undefined,async()=>assert.fail('Verified receipt should be reused'));
    await assert.rejects(requestLaunch(root,'release',{...request,targetRelease:'other'}),{code:'HTTPD_OPERATION_CONFLICT'});
    const next=await requestLaunch(root,'release',{...request,operationId:'ordinary-switch',targetRelease:'other'},undefined,async()=>assert.fail('Different release cannot be reconciled'));
    assert.equal(next.operation.target,'other');
    assert.equal(next.receipts['ordinary-switch'],undefined);
});

test('archives settled operations at the inline limit and keeps historical requests idempotent',async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'httpd-archived-receipts-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const old=process.env.NESTOS_HTTPD_CONTROL_DIR;
    process.env.NESTOS_HTTPD_CONTROL_DIR=path.join(root,'launchers');
    t.after(()=>{if(old===undefined)delete process.env.NESTOS_HTTPD_CONTROL_DIR;else process.env.NESTOS_HTTPD_CONTROL_DIR=old;});
    const version='current',serviceId='test';
    const requests=Array.from({length:512},(_,i)=>({operationId:'old-'+i,action:'switch',targetRelease:version,expectedCurrent:version,serviceId}));
    const receipts=Object.fromEntries(requests.map((request,i)=>[request.operationId,{operationId:request.operationId,
        fingerprint:requestFingerprint(request),result:'success',version,finishedAt:i+1}]));
    await changeLaunch(root,'release',()=>({schema:1,root,mode:'release',desiredState:'running',serviceId,args:[],currentRelease:version,
        operation:{id:'old-1',phase:'done'},receipts}));
    await requestLaunch(root,'release',{...requests[0],operationId:'next-version',targetRelease:'next'});
    const state=await readLaunch(root,'release');
    assert.equal(state.operation.id,'next-version');
    assert.equal(state.receipts['old-0'],undefined);
    assert.equal(state.receipts['old-1'].operationId,'old-1');
    assert.deepEqual(await readLaunchReceipt(root,'release','old-0',state),receipts['old-0']);
    assert.deepEqual(await waitLaunch(root,'release','old-0',100),receipts['old-0']);
    await requestLaunch(root,'release',requests[0],()=>assert.fail('Archived requests cannot run again'));
    await assert.rejects(requestLaunch(root,'release',{...requests[0],targetRelease:'other'}),{code:'HTTPD_OPERATION_CONFLICT'});
});
