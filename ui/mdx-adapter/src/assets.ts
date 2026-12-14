import { isReservedName, toBuffer, createMDXFile, FSError, guessMimeType, pathUtils, type IFileSystem } from '@nestos/vfs-core';
import type { AssetProvider } from '@nestos/mdxeditor';
import type { EditorFileResource } from '@nestos/ui-common-adapter';

function assetMimeType(name: string): string {
    const type = guessMimeType(name);
    return type === 'text/markdown' ? type + ';charset=utf-8' : type;
}

/** Reject traversal before forwarding a relative attachment name to a granted view. */
function assetName(name: string): string {
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some(part => part === '..' || part === '.')) {
        throw new Error('Invalid attachment name');
    }
    return name;
}

function documentImagePath(fs: IFileSystem, document: string, reference: string): string {
    const address = reference.split(/[?#]/, 1)[0]!;
    if (!address || /^(?:[a-z][a-z0-9+.-]*:|\/|@asset\/)/i.test(address)) throw new FSError('EINVAL', 'Invalid relative image path');
    const boundary = fs.discoveryRoot?.(document) ?? '/';
    const minimumDepth = pathUtils.depth(boundary);
    const parts = pathUtils.segments(pathUtils.dirname(document));
    for (const encoded of address.split('/')) {
        const part = decodeURIComponent(encoded);
        if (/[\/\\\0]/.test(part)) throw new FSError('EINVAL', 'Invalid relative image path');
        if (part === '..') {
            if (parts.length <= minimumDepth) throw new FSError('EACCES', 'Image path leaves the document view');
            parts.pop();
        } else if (part && part !== '.') parts.push(part);
    }
    const path = '/' + parts.join('/');
    if (!pathUtils.isUnder(path, boundary) || (fs.discoveryRoot?.(path) ?? '/') !== boundary) {
        throw new FSError('EACCES', 'Image path leaves the document view');
    }
    return path;
}

async function readDocumentImage(fs: IFileSystem, document: string, reference: string, signal: AbortSignal) {
    const path = documentImagePath(fs, document, reference);
    const mimeType = /\.avif$/i.test(path) ? 'image/avif' : guessMimeType(path);
    if (!mimeType.startsWith('image/')) throw new FSError('EINVAL', 'Unsupported document image type');
    const data = await fs.driver.readContent(path, { encoding: 'binary', signal });
    return { data, mimeType };
}

/** Share an in-flight capability read across a render. Each attachment still uses the granted view. */
function managedReader(fs:IFileSystem, documentPath:()=>string|undefined) {
    const checks=new Map<string,Promise<boolean>>();
    return async(name:string)=>{
        const path=documentPath();
        if(!path||name.includes('/')||name.includes('\0')||isReservedName(name))return null;
        assetName(name);
        let check=checks.get(path);
        if(!check){
            check=fs.capabilitiesAt(path).then(caps=>!!caps.assets).finally(()=>checks.delete(path));
            checks.set(path,check);
        }
        if(!await check||path!==documentPath())return null;
        const data=await fs.meta.assets.getAsset(path,name);
        return data===null||path!==documentPath()?null:toBuffer(data);
    };
}

export function createAssetProvider(fs?: IFileSystem, documentPath: () => string | undefined = () => undefined,
    assets?: IFileSystem): AssetProvider | undefined {
    if (!assets && (!fs || !documentPath())) return undefined;
    return {
        readDocumentImage: fs && documentPath() ? (reference, signal) => readDocumentImage(fs, documentPath()!, reference, signal) : undefined,
        read: assets ? name => assets.driver.readContent('/' + assetName(name), { encoding: 'binary' }) as Promise<ArrayBuffer>
            : managedReader(fs!, documentPath),
        upload: async (name, content) => {
            const node = assets ? await assets.driver.createFile({ parentPath: '/', name: assetName(name), content })
                : await fs!.meta.assets.putAsset(documentPath()!, assetName(name), content);
            return { name: node.name };
        },
        remove: fs&&!assets?async names=>{
            const path=documentPath();
            if(!path)throw new FSError('ENOENT','Missing document');
            const existing=new Set(await fs.meta.assets.listAssets(path));
            for(const name of names)if(existing.has(assetName(name)))await fs.meta.assets.deleteAsset(path,name);
        }:undefined,
        prune: () => fs && documentPath() ? createMDXFile(fs, documentPath()!).pruneUnusedAssets() : Promise.resolve(0),
        mimeType: assetMimeType,
    };
}

export function createFileResourceAssetProvider(resource: EditorFileResource, documentPath: () => string | undefined,
    signal?: AbortSignal): AssetProvider | undefined {
    const {assets} = resource;
    if (!assets && !resource.readDocumentImage) return undefined;
    const path = () => {
        const current = documentPath();
        if (!current) throw new FSError('ENOENT', 'Document path is unavailable');
        return current;
    };
    return {
        readDocumentImage: resource.readDocumentImage && ((reference, readSignal) => resource.readDocumentImage!(path(), reference, readSignal)),
        read: name => assets?.read(path(), assetName(name), signal) ?? Promise.resolve(null),
        upload: assets?.upload && ((name, content) => assets.upload!(path(), assetName(name), content)),
        remove: assets?.remove&& (async names=>{
            const owner=path(),existing=new Set((await assets.list(owner,signal)).map(item=>item.name));
            const selected=names.map(assetName).filter(name=>existing.has(name));
            if(selected.length)await assets.remove!(owner,selected);
        }),
        prune: assets?.prune && (() => assets.prune!(path())),
        mimeType: assetMimeType,
    };
}
