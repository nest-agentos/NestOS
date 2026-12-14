import {pathUtils,type FSNode,type IFileSystem} from '@nestos/vfs-core';
import {mergeStudyMetadata,studyMetadata,studyProperties,type StudyMetadata} from '@nestos/mdxeditor';
import {studyIndex} from './study-index';

const key='_mdx_plugin_study:defaults';
const fail=(code:string)=>Object.assign(new Error(code),{code});
function parents(fs:IFileSystem,folder:string){
    const root=fs.discoveryRoot?.(folder)??'/';
    const paths=[folder];
    while(folder!==root&&folder!=='/'){
        folder=pathUtils.dirname(folder);
        paths.unshift(folder);
    }
    return paths;
}

function values(node:FSNode|undefined|null):StudyMetadata{
    const meta=studyMetadata(node?.metadata?.[key])??{};
    delete meta.enabled;delete meta.type;
    return meta;
}

async function nodes(fs:IFileSystem,paths:string[],signal?:AbortSignal){
    if(!fs.driver.getNodes)return Promise.all(paths.map(path=>fs.driver.getNode(path,{signal})));
    const result=await fs.driver.getNodes(paths,{signal});
    return result.map(r=>{
        if(r.error)throw fail(r.error.code);
        return r.node;
    });
}

/** Resolve only the ancestry of this folder within the authorized view. */
export async function studyFolder(fs:IFileSystem,folder:string,signal?:AbortSignal){
    const path=pathUtils.normalize(folder);
    const chain=await nodes(fs,parents(fs,path),signal);
    const node=chain.pop();
    if(!node||node.type!=='directory')throw fail('ENOENT');
    const own=values(node),inherited=mergeStudyMetadata(...chain.map(values));
    return {path,own,inherited,effective:mergeStudyMetadata(inherited,own),stamp:JSON.stringify(node.metadata?.[key]??{}),readOnly:!!node.metadata?._readOnly};
}
export async function saveStudyFolder(fs:IFileSystem,initial:Awaited<ReturnType<typeof studyFolder>>,meta:StudyMetadata,signal:AbortSignal){
    const {path,stamp}=initial;
    const [node,caps]=await Promise.all([fs.driver.getNode(path,{signal}),fs.capabilitiesAt(path)]);
    if(!node||node.type!=='directory')throw fail('ENOENT');
    if(node.metadata?._readOnly||caps.readonly)throw fail('EROFS');
    const original=node.metadata?.[key]??{};
    if(JSON.stringify(original)!==stamp)throw fail('STUDY_DIRECTORY_CHANGED');
    const patch={...original as object} as Record<string,unknown>;
    for(const k of [...studyProperties,'tags'] as const){
        if(meta[k])patch[k]=meta[k];else delete patch[k];
    }
    signal.throwIfAborted();
    await fs.driver.updateMetadata(path,{[key]:patch});
    const saved=await fs.driver.getNode(path);
    if(!saved||JSON.stringify(values(saved))!==JSON.stringify(studyMetadata(meta)))throw fail('STUDY_DIRECTORY_RECEIPT');
    studyIndex(fs).defaultsChanged();
}
export async function studyFolderMap(fs:IFileSystem,documents:string[]){
    const folders=new Set(documents.map(path=>pathUtils.dirname(path)));
    const resolved=new Map(await Promise.all([...folders].map(async folder=>[folder,(await studyFolder(fs,folder)).effective] as const)));
    return new Map(documents.map(path=>[path,resolved.get(pathUtils.dirname(path))!]));
}
