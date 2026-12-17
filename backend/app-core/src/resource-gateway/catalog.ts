import {deny, type ArchiveAction, type ResourceContext, type ResourceRead} from './contracts';
import type {Input} from './state';

const roots = {sessions:'session.read', calendar:'calendar.read', swarms:'swarm.read', files:'files.read',
    mail:'mail.list', kanban:'kanban.read'};
const actionScope:Record<string,string>={gmail_trash:'mail.trash.propose',local_delete:'mail.delete.propose'};
const string = (maxLength:number) => ({type:'string', maxLength, minLength:1});
const integer = (minimum:number, maximum:number) => ({type:'integer', minimum, maximum});
const path = string(1024), operationId = string(100), collectionId = string(64), batchId = string(64), requestId = string(64);
const view={type:'string',enum:['active','archived','all']};
const page = {path,view, offset:integer(0,10000), limit:integer(1,50)};
const select = {operationId,path,view,limit:page.limit,sender:string(200),subject:string(200),
    connection:string(80),query:string(1000),days:integer(1,31),search:string(200)};
type Field = {type:string;maxLength?:number;minimum?:number;maximum?:number;enum?:readonly string[]};
function tool(name:string, description:string, properties:Record<string,Field>, required:string[], scopes:string[] = []) {
    const inputSchema = {type:'object',properties,required,additionalProperties:false};
    return {name,description,inputSchema,scopes};
}
const batchRef = {batchId,sourceOperationId:operationId};
const analysis = ['analysis.run'], deletion = Object.values(actionScope);
const archiving = ['mail.archive.propose','session.archive.propose','swarm.archive.propose'];
const proposals = [...deletion,...archiving];
const archivePaths = 'Use /mail/collections/{collectionId}, /sessions/{id} or /swarms/{id}.json. Requires human confirmation.';
const tools = [
    tool('fs_list','List authorized projections. Start at /. List /mail only for requested account discovery. On /sessions and /swarms use view for active, archived or all.',page,['path']),
    tool('fs_stat','Inspect projected metadata.',{path},['path']),
    tool('fs_query','Query a projection. /mail requires operationId and freezes up to 50 messages. Default to local mail. For latest messages pass limit only with path and operationId. Use connection only for explicit online Gmail requests. Reuse operationId for replay. Filter /mail, /sessions or /swarms by view.',
        {...page,...select},['path']),
    tool('fs_read','Read a resource. For mail use /mail/collections/{collectionId}/{index}/body.',{path,cursor:string(128)},['path']),
    tool('fs_read_many','Read up to four previews from a mail selection.',
        {collectionId,offset:page.offset,limit:integer(1,4)},['collectionId'],['mail.read']),
    tool('collection_create','Freeze /mail with filters or a page of files under /files.',select,['path','operationId'],['mail.list','files.read']),
    tool('collection_filter','Filter a mail selection by sender or subject.',
        {operationId,collectionId,sender:select.sender,subject:select.subject},['operationId','collectionId'],['mail.list']),
    tool('collection_diff','Compare mail selections from this grant.',
        {operationId,collectionId,previousId:collectionId},['operationId','collectionId','previousId'],['mail.list']),
    tool('session_batch','Start isolated analysis of a frozen collection. Returns accepted after persistence. Check operation_status, then session_results. Reuse operationId to reconnect.',
        {operationId,collectionId,prompt:string(800),batchSize:integer(1,10),maxConcurrency:integer(1,5),
            mode:{type:'string',enum:['preview','full']},retryOf:batchId},['operationId','collectionId','prompt'],analysis),
    tool('session_results','Read available summaries by batchId or original sourceOperationId.',batchRef,[],analysis),
    tool('operation_status','Use exactly one of batchId, sourceOperationId (original session_batch or proposal operationId), or requestId for a proposal.',
        {...batchRef,requestId},[],[...analysis,...proposals]),
    tool('operation_cancel','Stop an active analysis by batchId or original sourceOperationId.',batchRef,[],analysis),
    tool('fs_archive','Propose archiving. '+archivePaths,{path,operationId},['path','operationId'],archiving),
    tool('fs_restore','Propose restoring an archived item. '+archivePaths,{path,operationId},['path','operationId'],archiving),
    tool('fs_delete','Request human confirmation. gmail_trash moves to Trash. local_delete permanently removes local mail.',
        {operationId,collectionId,action:{type:'string',enum:Object.keys(actionScope)}},
        ['operationId','collectionId','action'],deletion),
    tool('operation_receipt','Read an operation receipt from this grant.',{requestId},['requestId'],proposals),
];
function visible(context:ResourceContext, entry:typeof tools[number]) {
    if (context.disclosure==='metadata' && entry.name==='fs_read_many') return false;
    if (entry.scopes.length && !entry.scopes.some(s=>context.scopes.includes(s))) return false;
    if (entry.scopes===analysis && !context.scopes.some(s=>s==='mail.read'||s==='files.read')) return false;
    try {context.require('tools.use',entry.name); return true;} catch {return false;}
}
export function resourceTools(context:ResourceContext) {
    return tools.filter(entry=>visible(context,entry)).map(({scopes,...definition})=>{
        if (definition.name!=='fs_delete') return definition;
        const inputSchema=definition.inputSchema, properties=inputSchema.properties;
        const allowed=properties.action.enum!.filter(action=>context.scopes.includes(actionScope[action]));
        return {...definition,inputSchema:{...inputSchema,properties:{...properties,action:{...properties.action,enum:allowed}}}};
    });
}
function valid(field:Field, value:unknown) {
    if (field.type==='integer') return typeof value==='number' && Number.isSafeInteger(value)
        && value>=field.minimum! && value<=field.maximum!;
    if (typeof value!=='string' || !value.trim() || value.length>(field.maxLength??100)) return false;
    return !field.enum || field.enum.includes(value);
}
export function validateInput(context:ResourceContext, name:string, input:Input) {
    const entry = tools.find(t=>t.name===name);
    if (!entry || !visible(context,entry)) deny();
    const {properties,required}=entry.inputSchema;
    if (!input || typeof input!=='object' || Array.isArray(input)) deny('RESOURCE_INPUT_INVALID');
    if (required.some(k=>!Object.hasOwn(input,k))) deny('RESOURCE_INPUT_INVALID');
    for(const [key,value] of Object.entries(input))
        if(!Object.hasOwn(properties,key) || !valid(properties[key],value)) deny('RESOURCE_INPUT_INVALID');
    if (name==='fs_delete' && !context.scopes.includes(actionScope[String(input.action)])) deny();
    if (input.path!==undefined) validatePath(context,name,input);
}
export function archivePath(path:string):{action:ArchiveAction;id:string} {
    const mail=/^\/mail\/collections\/(mc-[a-f0-9]{32})$/.exec(path);
    if (mail) return {action:'mail.archive',id:mail[1]};
    const session=/^\/sessions\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if (session) return {action:'session.archive',id:session[1]};
    const swarm=/^\/swarms\/([A-Za-z0-9_-]{1,128})\.json$/.exec(path);
    if (swarm) return {action:'swarm.archive',id:swarm[1]};
    deny('ARCHIVE_TARGET_INVALID');
}

function validateView(path:string, name:string) {
    if (!['/sessions','/swarms','/mail'].includes(path)) deny('RESOURCE_INPUT_INVALID');
    if (path==='/mail' && name==='fs_list') deny('RESOURCE_INPUT_INVALID');
}

function validatePath(context:ResourceContext, name:string, input:Input) {
    const path=resourcePath(context,input.path);
    if (context.disclosure==='metadata' && name==='fs_read'
        && (path.startsWith('/files/')||path.startsWith('/mail/'))) deny('RESOURCE_DISCLOSURE_DENIED');
    if (path.startsWith('/mail/') && name==='fs_read' && !context.scopes.includes('mail.read')) deny();
    if (name==='fs_archive' || name==='fs_restore') {
        if (!context.scopes.includes(archivePath(path).action+'.propose')) deny();
        return;
    }
    if (path==='/mail' && name==='fs_query' && !input.operationId) deny('INVALID_OPERATION_ID');
    if (input.view!==undefined) validateView(path,name);
    if (path==='/mail' || path.startsWith('/mail/')) return;
    const ignored=Object.keys(input).some(key=>!['path','limit','offset','operationId','view'].includes(key));
    if (ignored) deny('RESOURCE_INPUT_INVALID');
}
export function rootList(context:ResourceContext) {
    return Object.entries(roots).filter(([root,scope])=>context.scopes.includes(scope)
        || (root==='sessions' && context.scopes.includes('session.catalog.read'))).map(([key])=>'/'+key);
}
export function resourcePath(context:ResourceContext, value:unknown) {
    if (typeof value!=='string' || !value.startsWith('/') || /[%\\?#\u0000-\u001f\u007f]/u.test(value)) deny();
    if (value==='/') return value;
    if (value.normalize('NFC')!==value || /[\u202a-\u202e\u2066-\u2069\u2215\u2044\uff0f\uff3c]/u.test(value)) deny();
    const parts=value.slice(1).split('/');
    if (parts.some(p=>!p || p==='.' || p==='..') || !rootList(context).includes('/'+parts[0])) deny();
    return value;
}
export function resourceRead(context:ResourceContext, name:string, args:Input):ResourceRead {
    const path=resourcePath(context,args.path);
    return {method:name as ResourceRead['method'],path,view:args.view as ResourceRead['view'],offset:Number(args.offset??0),limit:Number(args.limit??20)};
}
