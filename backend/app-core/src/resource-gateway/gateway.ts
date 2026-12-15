import {inspectBatch} from '../session/analysis-batch';
import {resourceRead, rootList, validateInput} from './catalog';
import {deny, requireScope, type ResourceContext} from './contracts';
import {readSource, sourceFilesRevision} from './sources';
import {claim, prepareJournal, immutableState, operationKey, type Input} from './state';
import {analyzeFiles, fileStatus, freezeFiles} from './files';
import {mailAnalysis, mailCommand, readMail} from './mail';
import {propose, receipt} from './proposals';
import type {ApplicationRuntime} from '../runtime/create-application-runtime';

export async function checkResourceSession(runtime:ApplicationRuntime, userId:string,
    sessionId:string, branch:string, scopes:readonly string[]) {
    const operate=scopes.some(s=>s==='analysis.run'||s.endsWith('.propose'));
    if (!runtime.superadmin) deny();
    await runtime.superadmin.requireResourceSession(userId,sessionId,branch,operate);
}
export async function checkResourceGrant(runtime:ApplicationRuntime,userId:string,sessionId:string,
    branch:string,scopes:readonly string[]) {
    await checkResourceSession(runtime,userId,sessionId,branch,scopes);
    if (scopes.some(s=>s.startsWith('mail.')) && !scopes.includes('mail.list')) deny('MAIL_LIST_REQUIRED');
    if (scopes.includes('session.archive.propose') && !scopes.includes('session.catalog.read')) deny('SESSION_CATALOG_REQUIRED');
    if (scopes.includes('swarm.archive.propose') && !scopes.includes('swarm.read')) deny('SWARM_READ_REQUIRED');
    if (scopes.includes('analysis.run') && !scopes.some(s=>s==='files.read'||s==='mail.read')) deny('ANALYSIS_SOURCE_REQUIRED');
    return scopes.includes('files.read') ? sourceFilesRevision(runtime,sessionId) : undefined;
}
async function resource(context:ResourceContext, id:string, name:string, input:Input) {
    const create=name==='collection_create';
    const read=resourceRead(context,create?'fs_query':name,input);
    if (read.path==='/' && name==='fs_list') return {path:'/',items:rootList(context)};
    if (read.path.split('/')[1]==='mail') return readMail(context,id,read,input);
    if (create && read.path.split('/')[1]==='files') return freezeFiles(context,id,read);
    if (create) deny('RESOURCE_COLLECTION_UNSUPPORTED');
    return readSource(context,read);
}
async function batchStatus(context:ResourceContext,id:string,name:string,input:Input) {
    requireScope(context,'analysis.run');
    const store=immutableState(context);
    const batchId=input.batchId ? String(input.batchId)
        : await store.load('batch.index.'+operationKey(context,input.sourceOperationId));
    if (!batchId) deny('SESSION_BATCH_NOT_FOUND');
    const plan=await inspectBatch(store,batchId,context.userId,context.sessionId,context.branch);
    if (plan.sourceId.startsWith('fc-')) return fileStatus(context,plan,name);
    requireScope(context,'mail.read');
    const tool=name==='operation_cancel'?'session_cancel':name==='session_results'?'session_results':'session_status';
    return mailCommand(context,id)(tool,{batchId});
}
async function status(context:ResourceContext,id:string,name:string,args:Input) {
    if ([args.requestId,args.batchId,args.sourceOperationId].filter(Boolean).length!==1) deny('RESOURCE_INPUT_INVALID');
    if (args.requestId) return receipt(context,args.requestId);
    if (name==='operation_status' && args.sourceOperationId && context.scopes.some(s=>s.endsWith('.propose'))) {
        const key='proposal.index.'+operationKey(context,args.sourceOperationId);
        const requestId=await immutableState(context).load(key);
        if (requestId) return receipt(context,requestId);
    }
    return batchStatus(context,id,name,args);
}
const active=new WeakSet<ResourceContext['runtime']>();
async function analyze(context:ResourceContext,id:string,input:Input) {
    requireScope(context,'analysis.run');
    if (active.has(context.runtime)) deny('SESSION_BATCH_BUSY');
    active.add(context.runtime);
    try {
        return await (String(input.collectionId).startsWith('fc-')
            ? analyzeFiles(context,id,input) : mailAnalysis(context,id,input));
    } finally {active.delete(context.runtime);}
}
async function execute(context:ResourceContext, id:string, name:string, input:Input) {
    const {operationId,...args}=input;
    switch(name) {
        case 'fs_delete': case 'fs_archive': case 'fs_restore': return propose(context,id,name,args);
        case 'collection_filter': return mailCommand(context,id)('mail_filter',args);
        case 'collection_diff': return mailCommand(context,id)('collection_compare',args);
        case 'fs_read_many': return mailCommand(context,id)('collection_read',{limit:4,...args});
        case 'session_batch': return analyze(context,id,input);
        case 'session_results': case 'operation_cancel': case 'operation_status':
            return status(context,id,name,args);
        case 'operation_receipt': return receipt(context,args.requestId);
        default: return resource(context,id,name,input);
    }
}

/** Recheck authority before entry, inside providers and before delivery. */
export async function invokeResource(context:ResourceContext,id:string,name:string,input:Input) {
    context.require('mcp.use');
    await context.verify();
    await checkResourceSession(context.runtime,context.userId,context.sessionId,context.branch,context.scopes);
    validateInput(context,name,input);
    if (input.operationId!==undefined || (name==='fs_query' && input.path==='/mail') || name==='operation_cancel'
        || name==='fs_read_many' || (name==='fs_read' && String(input.path).startsWith('/mail/'))) await prepareJournal(context);
    if (input.operationId!==undefined) await claim(context,id,name,input);
    const result=await execute(context,id,name,input);
    await context.verify();
    return result;
}
