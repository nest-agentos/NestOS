import {getLocale} from '@nestos/common';
import {DocumentJob,recognitionCode,type Part} from '@nestos/ocr';
import {guessMimeType,pathUtils,type IFileSystem,type FSNode} from '@nestos/vfs-core';
import {pageParts} from './partial';
import {imagePath} from './entry';
import {checkSource,checkTarget,ConversionOutput,fileTarget,outputName} from './files';

export interface FolderPlan {
    path:string;
    images:FSNode[];
    targets:Map<number,string>;
    skipped:string[];
    occupied:Set<string>;
}
export async function planFolder(fs:IFileSystem,path:string,signal:AbortSignal):Promise<FolderPlan> {
    const [caps,folder,nodes]=await Promise.all([fs.capabilitiesAt(path),fs.driver.getNode(path,{signal}),
        fs.driver.getChildren(path,{signal,fields:'full'})]);
    if (caps.readonly || folder?.metadata._readOnly) throw new Error('EROFS');
    const compare=new Intl.Collator(getLocale(),{numeric:true});
    const images=nodes.filter(n=>n.type==='file' && imagePath(n.name) && !n.metadata._readOnly)
        .sort((a,b)=>compare.compare(a.name,b.name)||a.name.localeCompare(b.name));
    const occupied=new Set(nodes.map(n=>n.name.toLowerCase()));
    const reserved=new Set<string>(),skipped:string[]=[],targets=new Map<number,string>();
    images.forEach((node,i)=>{
        const base=outputName(node.name);
        const name=reserved.has(base.toLowerCase())?node.name+'.md':base;
        reserved.add(base.toLowerCase());
        if(occupied.has(name.toLowerCase()) || (name!==base && reserved.has(name.toLowerCase())))skipped.push(node.name);
        else {reserved.add(name.toLowerCase());targets.set(i+1,fileTarget(node.path,name));}
    });
    return {path,images,targets,skipped,occupied};
}

export async function folderImage(fs:IFileSystem,node:FSNode,signal:AbortSignal) {
    await checkSource(fs,node);
    signal.throwIfAborted();
    const bytes=await fs.driver.readContent(node.path,{encoding:'binary',signal});
    return new Blob([bytes],{type:/\.avif$/i.test(node.name)?'image/avif':guessMimeType(node.name)});
}

interface Options {
    fs:IFileSystem; plan:FolderPlan;book?:boolean; target?:string; operationId:string; monochrome:boolean;
    recognize(image:Blob,signal:AbortSignal):Promise<string>;
}

export class FolderJob {
    private readonly outputs=new Map<number,ConversionOutput>();
    private readonly drafts=new Map<number,ConversionOutput>();
    private readonly parts=new Map<number,Part[]>();
    private readonly jobs=new Map<number,DocumentJob>();
    readonly layouts=new Map<number,readonly import('@nestos/ocr').Block[]>();
    private figures=new Map<string,File>();
    readonly sheets=new Map<number,string>();
    readonly written=new Map<number,string>();
    readonly failures=new Map<number,string>();
    readonly pages:number[];
    private active!:AbortSignal;
    constructor(private options:Options) {
        const {plan,target}=options;
        this.pages=target||options.book ? plan.images.map((_,i)=>i+1) : [...plan.targets.keys()];
    }
    private task(i:number) {
        let job=this.jobs.get(i);
        if (!job) {
            const {plan,monochrome,recognize}=this.options;
            job=new DocumentJob({mode:'ocr',monochrome,pages:[i],recognize,
                source:{count:plan.images.length,image:n=>folderImage(this.options.fs,plan.images[n-1]!,this.active)}});
            this.jobs.set(i,job);
        }
        return job;
    }
    get pendingRequests() {
        let count=0;
        for(const job of this.jobs.values())count+=job.pendingRequests;
        return count;
    }
    private async write(index:number,source:FSNode|FSNode[],path:string) {
        const {fs,operationId}=this.options,prior=this.drafts.get(index);
        const parts=index===0?this.combined():this.parts.get(index)!;
        const output=this.outputs.get(index)??new ConversionOutput(parts,operationId+'-'+index);
        this.outputs.set(index,output);
        const receipt=prior?await output.amend(fs,source,prior,this.active)
            :await output.save(fs,source,path,output.markdown,this.active);
        this.written.set(index,receipt);
        this.outputs.delete(index);
        this.drafts.set(index,output);
        if(index)this.sheets.set(index,output.markdown);
        else this.pages.forEach(i=>{
            const md=new ConversionOutput(this.parts.get(i)!,operationId+'-0').markdown;
            this.sheets.set(i,md);
            this.parts.set(i,[md]);
        });
    }
    private combined():Part[] {
        return this.pages.flatMap(i=>this.parts.get(i)!);
    }
    private async recognize(i:number,job:DocumentJob) {
        await this.drafts.get(i)?.verify(this.options.fs);
        await job.run(this.active,()=>{});
        const parts=await pageParts(job,i,this.active);
        this.layouts.set(i,job.layouts.get(i)??[]);
        if(this.options.book){
            const output=new ConversionOutput(parts,this.options.operationId+'-'+i);
            for(const [key,value] of output.figures)this.figures.set(key,value);
            this.sheets.set(i,output.markdown);this.parts.set(i,[output.markdown]);
        }else if(this.options.target){
            const name=this.options.plan.images[i-1]!.name.replace(/[\r\n]/g,' ').replace(/[^\p{L}\p{N} ._-]/gu,'_');
            this.parts.set(i,['## '+name,...parts]);
        }else this.parts.set(i,parts);
    }
    async asset(i:number,name:string) {
        if(this.options.book)return this.figures.get(name);
        const path=this.written.get(this.options.target?0:i);
        if(!path||!name.startsWith(this.options.operationId+'-'))return;
        const data=await this.options.fs.meta.assets.getAsset(path,name);
        if(data)return new Blob([data instanceof Uint8Array?new Uint8Array(data):data],{type:guessMimeType(name)});
    }
    async correct(edits:Map<number,string>,signal:AbortSignal) {
        const {target,plan,operationId,fs}=this.options;
        const keys=target?[0]:[...edits.keys()];
        for(const key of keys){
            signal.throwIfAborted();
            const prior=this.drafts.get(key);
            if(!prior||this.outputs.has(key))throw new Error('OCR_INCOMPLETE');
            const items=target?this.pages:[key];
            const content=items.map(i=>edits.get(i)??this.sheets.get(i)!).join('\n\n');
            if(!content.trim())throw new Error('OCR_EMPTY');
            const output=new ConversionOutput([content],operationId+'-'+key);
            await output.amend(fs,target?plan.images:plan.images[key-1]!,prior,signal);
            this.drafts.set(key,output);
            for(const i of items)if(edits.has(i)){
                this.sheets.set(i,edits.get(i)!);
                if(target)this.parts.set(i,[edits.get(i)!]);
                this.failures.delete(i);this.jobs.delete(i);edits.delete(i);
            }
        }
    }
    private async convert(i:number) {
        const {plan,target}=this.options,job=this.task(i);
        if(!this.outputs.has(i))await this.recognize(i,job);
        if(!target&&!this.options.book){
            await this.write(i,plan.images[i-1]!,plan.targets.get(i)!);
            this.parts.delete(i);
        }
        if(job.failed.size)throw new Error(job.failed.get(i));
        this.jobs.delete(i);
    }
    private async scan(progress:(i:number,done:number)=>void) {
        let done=0;
        for(const i of this.pages) {
            this.active.throwIfAborted();
            if(!this.failures.has(i)&&(this.written.has(i)||this.parts.has(i))){done++;continue;}
            progress(i,done);
            try {
                await this.convert(i);
                this.failures.delete(i);done++;
            } catch(error){this.active.throwIfAborted();this.failures.set(i,recognitionCode(error));}
        }
    }
    async run(signal:AbortSignal,progress:(i:number,done:number)=>void) {
        const {fs,target,plan}=this.options;
        this.active=signal;
        signal.throwIfAborted();
        if(target&&!this.outputs.has(0)){
            const prior=this.drafts.get(0);
            if(prior)await prior.verify(fs);
            else await checkTarget(fs,target);
        }
        if(!this.outputs.has(0))await this.scan(progress);
        if(target&&this.parts.size===this.pages.length)await this.write(0,plan.images,target);
    }
}

export function folderTarget(plan:FolderPlan,title:string) {
    return fileTarget(pathUtils.join(plan.path,'image.png'),title);
}
