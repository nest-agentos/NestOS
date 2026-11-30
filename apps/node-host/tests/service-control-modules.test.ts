import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {serviceControlModules} from '../src/runtime/service-control-modules';
import {ServiceDiagnosticGrants} from '../src/runtime/service-diagnostic-grants';
afterEach(()=>vi.unstubAllEnvs());

it('runs the registered project verifier with its bound release and cancellation signal',async({onTestFinished})=>{
 const directory=await mkdtemp(path.join(tmpdir(),'batch-verifier-')),module=path.join(directory,'verifier.mjs');
 onTestFinished(()=>rm(directory,{recursive:true,force:true}));
 await writeFile(module,`export const verificationSuite=()=>({cases:[{id:'check',kind:'decision'}]});
 export async function verifyBatch(request,{signal}) {
   signal.throwIfAborted();
   return request.checks.map(check=>({id:check.id,outcome:'passed',evidence:request.serviceId+'@'+request.version}));
 }`);
 const project={serverId:'node',serverProjectId:'repo',principalId:'owner',alias:'prj',root:'/source'};
 vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'web',verificationModule:module,...project}]));
 const primary={describe:async()=>({id:'web',version:'v2'}),submit:vi.fn(),inspect:vi.fn()},control=serviceControlModules(primary)!;
 const target={operationId:'batch',serviceId:'web',version:'v2',sourceCommit:'a'.repeat(40),project};
 const cancel=new AbortController();
 await expect(control.batchVerificationAvailable!('web',project)).resolves.toBe(true);
 const suite=await control.verificationSuite!(target,{signal:cancel.signal});
 expect(suite).toMatchObject({cases:[{id:'check',kind:'decision'}],revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
 const request={...target,suiteRevision:suite?.revision,checks:[{id:'check',instructions:'fixture'}]};
 await expect(control.verifyBatch!(request,{signal:cancel.signal})).resolves.toEqual([{id:'check',outcome:'passed',evidence:'web@v2'}]);
 await expect(control.verifyBatch!({...request,project:{...project,alias:'other'}},{signal:cancel.signal})).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 await writeFile(module,'export const verifyBatch=()=>[];');
 await expect(control.verifyBatch!(request,{signal:cancel.signal})).rejects.toMatchObject({code:'BATCH_VERIFICATION_SUITE_CHANGED'});
 cancel.abort();
 await expect(control.verifyBatch!(request,{signal:cancel.signal})).rejects.toMatchObject({name:'AbortError'});
 expect(primary.submit).not.toHaveBeenCalled();
});

it('blocks reads outside the verifier mount and clears the host environment',async({onTestFinished})=>{
 const directory=await mkdtemp(path.join(tmpdir(),'batch-verifier-sandbox-')),module=path.join(directory,'verifier.mjs');
 onTestFinished(()=>rm(directory,{recursive:true,force:true}));
 const privateFile=path.join(directory,'private.txt');await writeFile(privateFile,'host data');
 const project={serverId:'node',serverProjectId:'repo',principalId:'owner',alias:'prj',root:'/source'};
 vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'web',verificationModule:module,...project}]));
 vi.stubEnv('VERIFICATION_HOST_ONLY','secret');
 await writeFile(module,`import {readFile} from 'node:fs/promises';
 export async function verificationSuite(){
   if(process.env.VERIFICATION_HOST_ONLY)throw new Error('inherited host environment');
   await readFile(${JSON.stringify(privateFile)},'utf8');return {cases:[]};
 }`);
 const control=serviceControlModules({describe:async()=>({id:'web',version:'v2'}),submit:vi.fn(),inspect:vi.fn()})!;
 await expect(control.verificationSuite!({operationId:'sandbox-denied',serviceId:'web',version:'v2',sourceCommit:'a'.repeat(40),project},
  {signal:new AbortController().signal})).rejects.toMatchObject({code:'BATCH_VERIFICATION_PERMISSION_DENIED'});
});

it('runs only requested declarative checks and preserves a separate permission error',async({onTestFinished})=>{
 const directory=await mkdtemp(path.join(tmpdir(),'batch-declared-')),module=path.join(directory,'verifier.mjs');
 onTestFinished(()=>rm(directory,{recursive:true,force:true}));
 await writeFile(module,`import {networkInterfaces} from 'node:os';
 import {readFile} from 'node:fs/promises';
 export const verificationCases=[
   {id:'ok',kind:'decision',run:async()=>({outcome:'passed',evidence:Object.keys(networkInterfaces()).every(key=>key==='lo')?'isolated':'exposed'})},
   {id:'restricted',kind:'decision',run:async()=>readFile('/not-mounted/private','utf8')},
   {id:'not-requested',kind:'decision',run:async()=>{throw new Error('unselected')}},
 ];`);
 const project={serverId:'node',serverProjectId:'repo',principalId:'owner',alias:'prj',root:'/source'};
 vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'web',verificationModule:module,...project}]));
 const control=serviceControlModules({describe:async()=>({id:'web',version:'v2'}),submit:vi.fn(),inspect:vi.fn()})!;
 const target={operationId:'declarative',serviceId:'web',version:'v2',sourceCommit:'a'.repeat(40),project};
 const context={signal:new AbortController().signal};
 const suite=await control.verificationSuite!(target,context);
 expect(suite?.cases.map(row=>row.id)).toEqual(['ok','restricted','not-requested']);
 const checks=['ok','restricted'].map(id=>({id,instructions:''}));
 await expect(control.verifyBatch!({...target,suiteRevision:suite?.revision,checks},context)).resolves.toEqual([
  {id:'ok',outcome:'passed',evidence:'isolated'},
  {id:'restricted',outcome:'manual',code:'BATCH_VERIFICATION_PERMISSION_DENIED',evidence:'BATCH_VERIFICATION_PERMISSION_DENIED'},
 ]);
});

it('dispatches only to the explicitly registered target and keeps its private options out of descriptors',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'service-module-'));
 try{const module=path.join(root,'controller.mjs');await writeFile(module,"export const createServiceControl=async options=>({describe:async()=>({id:options.id,version:'node-version'}),submit:async request=>{if(request.serviceId!==options.id)throw Error('wrong target')},inspect:async()=>({state:'succeeded',version:'node-version'})});");
  vi.stubEnv('NESTOS_SERVICE_MODULES',JSON.stringify([{id:'node',module,options:{id:'node',credential:'private'}}]));
  const primary={describe:async()=>({id:'web',version:'web-version'}),submit:vi.fn(),inspect:vi.fn()},control=serviceControlModules(primary)!;
  expect(await control.describe()).toEqual({id:'web',version:'web-version'});
  expect(await control.describe('node')).toEqual({id:'node',version:'node-version'});
  await control.submit({operationId:'replace',serviceId:'node',expectedVersion:'old',targetVersion:'new'});expect(primary.submit).not.toHaveBeenCalled();
  await expect(control.describe('unknown')).rejects.toMatchObject({code:'SERVICE_TARGET_UNAVAILABLE'});
 }finally{await rm(root,{recursive:true,force:true});}
});

it('recognizes the registered active checkout through an alias and rejects a clone and other project',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'self-service-project-'));
 try{
  const source=path.join(root,'source'),clone=path.join(root,'clone'),alias=path.join(root,'alias');
  await mkdir(source);await mkdir(clone);await symlink(source,alias);
  const id='httpd-self',project={serverId:'node',serverProjectId:'self',principalId:'owner',alias:'prj',root:'/source'};
  vi.stubEnv('NESTOS_HTTPD_SERVICE_ID',id);vi.stubEnv('INIT_CWD',alias);
  vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'httpd',sourceCheckout:source,...project}]));
  const control=serviceControlModules({describe:async()=>({id,version:'current'}),submit:vi.fn(),inspect:vi.fn()})!;
  await expect(control.describeForProject!('httpd',project)).resolves.toMatchObject({id,project});
  await expect(control.describeForProject!('httpd',{...project,serverProjectId:'clone'})).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
  vi.stubEnv('INIT_CWD',clone);
  await expect(control.describeForProject!('httpd',project)).rejects.toMatchObject({code:'SERVICE_PROJECT_SOURCE_CHECKOUT_MISMATCH'});
 }finally{await rm(root,{recursive:true,force:true});}
});
it('keeps the primary service available when an unrelated plugin cannot load',async()=>{
 vi.stubEnv('NESTOS_SERVICE_MODULES',JSON.stringify([{id:'node',module:'/missing/controller.mjs'}]));
 const control=serviceControlModules({describe:async()=>({id:'web',version:'v'}),submit:vi.fn(),inspect:vi.fn()})!;
 expect(await control.describe('web')).toMatchObject({id:'web'});
 await expect(control.describe('node')).rejects.toBeDefined();
});

it('requires the admin-bound Cells project and rechecks authorization before submitting a self update',async({onTestFinished})=>{
 const id='httpd-bound',project={serverId:'cells-node',serverProjectId:'project-a',principalId:'owner',alias:'prj',root:'/x1'};
 vi.stubEnv('NESTOS_HTTPD_SERVICE_ID',id);
 vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'httpd',...project}]));
 vi.stubEnv('NESTOS_SERVICE_DIAGNOSTIC_PROJECTS',process.env.NESTOS_SERVICE_PROJECTS);
 const primary={describe:async()=>({id,version:'old'}),verifyArtifact:vi.fn(),submit:vi.fn(),inspect:vi.fn(async()=>({state:'succeeded' as const,version:'new'}))};
 const directory=await mkdtemp(path.join(tmpdir(),'diagnostic-grants-'));
 onTestFinished(()=>rm(directory,{recursive:true,force:true}));
 const control=serviceControlModules(primary,new ServiceDiagnosticGrants(path.join(directory,'grants')))!;
 expect(await control.describeForProject!('httpd',project)).toEqual({id,version:'old',project});
 await expect(control.describeForProject!('httpd',{...project,serverProjectId:'project-b'})).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 await expect(control.readDiagnosticsForProject!({...project,serverProjectId:'project-b'},'project-b',{operationId:'check'}))
    .rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 await expect(control.readDiagnosticsForProject!(project,'project-a',{operationId:'check'}))
    .rejects.toMatchObject({code:'SERVICE_DIAGNOSTICS_DISABLED'});
 vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'httpd',...project,diagnostics:true}]));
 vi.stubEnv('NESTOS_SERVICE_DIAGNOSTIC_PROJECTS',process.env.NESTOS_SERVICE_PROJECTS);
 await expect(control.readDiagnosticsForProject!(project,'project-a',{}))
    .rejects.toMatchObject({code:'SERVICE_DIAGNOSTICS_QUERY_INVALID'});
 await expect(control.describeForProject!('httpd',{...project,root:'/other'})).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 const verification={operationId:'build',serviceId:id,version:'new',sha256:'a'.repeat(64),sourceVersion:'b'.repeat(40),project};
 await control.verifyArtifact!(verification);
 await expect(control.verifyArtifact!({...verification,project:{...project,root:'/other'}})).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 expect(primary.verifyArtifact).toHaveBeenCalledExactlyOnceWith(verification);
 const request={operationId:'swap',serviceId:id,expectedVersion:'old',targetVersion:'new',project};
 await control.submit(request);
 expect(primary.submit).toHaveBeenCalledExactlyOnceWith(request);
 vi.stubEnv('NESTOS_SERVICE_PROJECTS','[]');
 await expect(control.submit(request)).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 await expect(control.inspect(request)).resolves.toMatchObject({state:'succeeded',version:'new'});
});

it('reads and saves diagnostic access only for the registered project binding',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'service-diagnostics-'));
 try{
  const id='httpd-bound',project={serverId:'cells-node',serverProjectId:'project-a',principalId:'owner',alias:'prj',root:'/x1'};
  vi.stubEnv('NESTOS_HTTPD_SERVICE_ID',id);
  const deployment={...project,serverProjectId:'vm-project'};
  vi.stubEnv('NESTOS_SERVICE_PROJECTS',JSON.stringify([{serviceId:'httpd',...deployment}]));
  vi.stubEnv('NESTOS_SERVICE_DIAGNOSTIC_PROJECTS',JSON.stringify([{serviceId:'httpd',...project}]));
  const primary={describe:async()=>({id,version:'current'}),submit:vi.fn(),inspect:vi.fn()};
  const control=serviceControlModules(primary,new ServiceDiagnosticGrants(path.join(root,'grants')))!;
  await expect(control.diagnosticProjects!()).resolves.toEqual([project]);
  await expect(control.describeForProject!('httpd',project)).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
  await expect(control.describeForProject!('httpd',deployment)).resolves.toMatchObject({project:deployment});
  await expect(control.diagnosticAccess!(deployment)).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
  const current=await control.diagnosticAccess!(project);
  expect(current.sources).toEqual([]);
  const update={expectedRevision:current.revision,operationId:'save-a',sources:['httpd' as const]};
  await expect(control.saveDiagnosticAccess!({...project,root:'/other'},update))
      .rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
  const saved=await control.saveDiagnosticAccess!(project,update);
  expect(saved.sources).toEqual(['httpd']);
  await expect(control.saveDiagnosticAccess!(project,{expectedRevision:saved.revision,operationId:'revoke-a',sources:[]}))
      .resolves.toMatchObject({sources:[]});
  await expect(control.readDiagnosticsForProject!(project,'project-a',{operationId:'check'}))
      .rejects.toMatchObject({code:'SERVICE_DIAGNOSTICS_DISABLED'});
  vi.stubEnv('NESTOS_SERVICE_DIAGNOSTIC_PROJECTS','[]');
  await expect(control.diagnosticAccess!(project)).rejects.toMatchObject({code:'SERVICE_PROJECT_UNAUTHORIZED'});
 }finally{await rm(root,{recursive:true,force:true});}
});
