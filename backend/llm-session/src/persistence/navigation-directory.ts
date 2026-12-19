import {FSError, type IFileSystem, type ISeqFileTransaction} from '@nestos/vfs-core';
import type {SessionFolder} from './types';

const path='/var/lib/sessions/folders.seq';
const key='directory-presence/1';
export const deleting='deleting/';
type Presence={prefixes:string[]};
type Directory={folders:SessionFolder[]; present?:Set<string>};
type Context={getStore():object|undefined;run<T>(token:object,read:()=>Promise<T>):Promise<T>};

function directoryPrefix(entry:string) {
    return entry.slice(0,entry.indexOf('/', 'navigation/'.length)+1);
}

// Empty directories are proven by the absence of their prefix, never by a time-based negative cache.
export async function preparePresence(fs:IFileSystem) {
    const seq=fs.meta.seq!;
    if (await seq.getEntry(path,key)!==null) return;
    await seq.transaction!(async tx=>{
        if (await tx.getEntry(path,key)!==null) return;
        const prefixes=new Set<string>();
        await tx.walkEntries(path,row=>{prefixes.add(directoryPrefix(row.key));return true;},{keyPrefix:'navigation/'});
        await tx.walkEntries(path,()=>{prefixes.add(deleting);return false;},{keyPrefix:deleting,limit:1});
        await tx.setEntry(path,key,JSON.stringify({prefixes:[...prefixes]}));
    });
}

export async function markPresent(tx:ISeqFileTransaction,entry:string) {
    const raw=await tx.getEntry(path,key);
    if (!raw) return;
    const state=JSON.parse(raw) as Presence;
    const prefix=entry===deleting ? deleting : directoryPrefix(entry);
    if (state.prefixes.includes(prefix)) return;
    state.prefixes.push(prefix);
    await tx.setEntry(path,key,JSON.stringify(state));
}

export async function clearIfEmpty(tx:ISeqFileTransaction,entry:string) {
    const prefix=entry===deleting ? deleting : directoryPrefix(entry);
    let found=false;
    await tx.walkEntries(path,()=>{found=true;return false;},{keyPrefix:prefix,limit:1});
    if (found) return;
    const raw=await tx.getEntry(path,key);
    if (!raw) return;
    const {prefixes}=JSON.parse(raw) as Presence;
    await tx.setEntry(path,key,JSON.stringify({prefixes:prefixes.filter(p=>p!==prefix)}));
}

export class NavigationDirectory {
    private readonly scopes=new WeakMap<object,{read?:Promise<Directory>}>();
    constructor(private fs:IFileSystem, private context?:Context) {}
    async run<T>(read:()=>Promise<T>) {
        if (!this.context) return read();
        const token={};
        this.scopes.set(token,{});
        try {return await this.context.run(token,read);}
        finally {this.scopes.delete(token);}
    }
    current() {
        const token=this.context?.getStore();
        const scope=token && this.scopes.get(token);
        if (scope) return scope.read??=this.load();
    }
    private async load():Promise<Directory> {
        const rows=await this.fs.meta.seq!.getEntries(path,['folders',key]);
        const folders=JSON.parse(rows.folders??'[]');
        if (!Array.isArray(folders)) throw new FSError('EIO','Invalid Session folder record');
        const raw=rows[key];
        const presence:Presence|undefined=raw ? JSON.parse(raw) : undefined;
        return {folders,present:presence && new Set(presence.prefixes)};
    }
}
