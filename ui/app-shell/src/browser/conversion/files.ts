import {FSError, pathUtils, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import type {Part} from '@nestos/ocr';

export function outputName(path:string) {
    return path.slice(path.lastIndexOf('/')+1).replace(/\.[^.]+$/,'')+'.md';
}
export function fileTarget(source:string, name:string) {
    const title=name.trim();
    if (!/^[^/\\\x00-\x1f]+\.md$/i.test(title) || title.startsWith('.')) throw new Error('OCR_FILENAME');
    return pathUtils.join(pathUtils.dirname(source),title);
}

export async function checkTarget(fs:IFileSystem, target:string) {
    const parent=pathUtils.dirname(target);
    const [caps,folder,exists]=await Promise.all([fs.capabilitiesAt(parent),fs.driver.getNode(parent),fs.driver.getNode(target)]);
    if (caps.readonly || folder?.metadata._readOnly) throw new FSError('EROFS','EROFS');
    if (exists) throw new FSError('EEXIST','EEXIST');
}

function matchSource(source:FSNode,node:FSNode|null) {
    if (!node || node.version!==source.version || node.modifiedAt!==source.modifiedAt ||
        node.sourceIdentity!==source.sourceIdentity || node.revision!==source.revision) throw new Error('OCR_SOURCE_CHANGED');
}

export async function checkSource(fs:IFileSystem,source:FSNode) {
    matchSource(source,await fs.driver.getNode(source.path));
}

async function checkSources(fs:IFileSystem,source:FSNode|FSNode[]) {
    if (!Array.isArray(source)) return checkSource(fs,source);
    for (let i=0;i<source.length;i+=64) {
        const group=source.slice(i,i+64);
        if (!fs.driver.getNodes) {await Promise.all(group.map(item=>checkSource(fs,item)));continue;}
        const results=await fs.driver.getNodes(group.map(n=>n.path));
        group.forEach((item,index)=>matchSource(item,results[index]?.node??null));
    }
}

/** Use the same managed attachments as the editor. Never overwrite another document. */
export class ConversionOutput {
    readonly figures=new Map<string,File>();
    readonly markdown:string;
    created?:FSNode;
    constructor(parts:Part[], operationId:string) {
        this.markdown=parts.map(part=>{
            if (typeof part==='string') return part;
            const name=operationId+'-'+part.name;
            this.figures.set(name,part);
            return '!['+part.name+'](@asset/'+name+')';
        }).join('\n\n');
    }
    async save(fs:IFileSystem,source:FSNode|FSNode[],target:string,content:string,signal:AbortSignal) {
        if (!this.created) {
            if (!content.trim()) throw new Error('OCR_EMPTY');
            await Promise.all([checkSources(fs,source),checkTarget(fs,target)]);
            signal.throwIfAborted();
            this.created=await fs.driver.createFile({parentPath:pathUtils.dirname(target),name:pathUtils.basename(target),content,overwrite:false});
        } else await checkSource(fs,this.created);
        const path=this.created.path;
        if (path!==target) throw new Error('OCR_TARGET_CHANGED');
        for (const [name,file] of this.figures) {
            signal.throwIfAborted();
            if (content.includes('@asset/'+name)) {
                const asset=await fs.meta.assets.putAsset(path,name,await file.arrayBuffer());
                if (asset.name!==name) throw new Error('OCR_ASSET_FAILED');
            }
            this.figures.delete(name);
        }
        return path;
    }
}
