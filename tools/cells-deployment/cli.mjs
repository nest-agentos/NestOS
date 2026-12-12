#!/usr/bin/env node
import {fileURLToPath} from 'node:url';
import {createServiceControl} from './index.mjs';
import {fail} from './artifact.mjs';
import {build, finishedTarget, includeRegisteredTargets, parseRedeployArgs, redeploy, redeployStatus, targetsFor, registeredOptions} from './redeploy.mjs';
const root=fileURLToPath(new URL('../..',import.meta.url));
try{
 const [verb, ...rest] = process.argv.slice(2);
 if (verb === 'redeploy') {
  const {targets, configOnly, version} = parseRedeployArgs(rest);
  const report = await redeploy(root, await includeRegisteredTargets(targets), undefined, {configOnly, version});
  console.log(JSON.stringify(report));
  if (!report.targets.every(finishedTarget)) process.exitCode = 1;
 } else if (verb === 'redeploy-status') {
  const [argument, operation, ...extra] = rest;
  const targets = await includeRegisteredTargets(targetsFor(argument));
  if (extra.length) throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
  const report = await redeployStatus(root, targets, operation);
  console.log(JSON.stringify(report));
  if (!report.targets.every(finishedTarget)) process.exitCode = 1;
 } else if(verb==='pack-workload'){
  if(rest.length!==2)throw fail('CELLS_PACK_ARGUMENTS_INVALID');
  const {packWorkload}=await import('./bootstrap.mjs');
  const result=await packWorkload(root,...rest);
  console.log(JSON.stringify({operation:'cells.pack-workload',result:'success',...result}));
 } else if(verb==='describe'){
  if(rest.length!==1)throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
  console.log(JSON.stringify(await(await createServiceControl(await registeredOptions(rest[0]))).describe()));
 }else{
 if(process.argv[2]!=='build')throw fail('CELLS_BUILD_COMMAND_REQUIRED');
 const result=await build(root);
 console.log(JSON.stringify({operation:'cells.build',result:'success',version:result.value.id,evidence:{path:'release/cells/'+result.value.id+'/release.json',sha256:result.digest}}));
}
}catch(error){console.error(JSON.stringify({operation:'cells.'+(process.argv[2]??'build'),result:'failure',code:error.code??'CELLS_BUILD_FAILED'}));process.exitCode=1;}
