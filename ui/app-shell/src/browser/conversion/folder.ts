import {getLocale} from '@nestos/common';
import {DocumentJob,recognitionCode,type Part} from '@nestos/ocr';
import {guessMimeType,pathUtils,type IFileSystem,type FSNode} from '@nestos/vfs-core';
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

interface Options {
    fs:IFileSystem; plan:FolderPlan; target?:string; operationId:string; monochrome:boolean;
    recognize(image:Blob,signal:AbortSignal):Promise<string>;
}

export class FolderJob {
    private readonly outputs=new Map<number,ConversionOutput>();
    private readonly jobs=new Map<number,DocumentJob>();
    readonly written=new Map<number,string>();
    readonly failures=new Map<number,string>();
    readonly pages:number[];
    private active!:AbortSignal;
    constructor(private options:Options) {
        const {plan,target}=options;
        this.pages=target ? plan.images.map((_,i)=>i+1) : [...plan.targets.keys()];
    }
    private task(i:number) {
        let job=this.jobs.get(i);
        if (!job) {
            const {plan,monochrome,recognize}=this.options;
            job=new DocumentJob({mode:'ocr',monochrome,pages:[i],recognize,
                source:{count:plan.images.length,image:n=>this.read(n)}});
            this.jobs.set(i,job);
        }
        return job;
    }
    get pendingRequests() {
        let count=0;
        for(const job of this.jobs.values())count+=job.pendingRequests;
        return count;
    }
    private async read(i:number) {
        const {fs,plan}=this.options,node=plan.images[i-1]!;
        await checkSource(fs,node);
        const bytes=await fs.driver.readContent(node.path,{encoding:'binary',signal:this.active});
        return new Blob([bytes],{type:/\.avif$/i.test(node.name)?'image/avif':guessMimeType(node.name)});
    }
    private async write(index:number,source:FSNode|FSNode[],path:string,parts:()=>Part[]) {
        const {fs,operationId}=this.options;
        const output=this.outputs.get(index)??new ConversionOutput(parts(),operationId+'-'+index);
        this.outputs.set(index,output);
        const receipt=await output.save(fs,source,path,output.markdown,this.active);
        this.written.set(index,receipt);
        this.outputs.delete(index);
    }
    private combined():Part[] {
        return this.pages.flatMap(i=>{
            const name=this.options.plan.images[i-1]!.name.replace(/[\r\n]/g,' ').replace(/[^\p{L}\p{N} ._-]/gu,'_');
            return ['## '+name,...this.task(i).result()];
        });
    }
    private async convert(i:number) {
        const {plan,target}=this.options,job=this.task(i);
        await job.run(this.active,()=>{});
        if(job.failed.size) throw new Error(job.failed.get(i));
        if(target)return;
        await this.write(i,plan.images[i-1]!,plan.targets.get(i)!,()=>job.result());
        this.jobs.delete(i);
    }
    async run(signal:AbortSignal,progress:(i:number,done:number)=>void) {
        const {fs,target,plan}=this.options;
        this.active=signal;
        if(target&&!this.outputs.has(0))await checkTarget(fs,target);
        let done=0;
        for(const i of this.pages) {
            signal.throwIfAborted();
            if(this.written.has(i)){done++;continue;}
            progress(i,done);
            try {
                await this.convert(i);
                this.failures.delete(i);done++;
            } catch(error){signal.throwIfAborted();this.failures.set(i,recognitionCode(error));}
        }
        if(target&&!this.failures.size&&!this.written.size)await this.write(0,plan.images,target,()=>this.combined());
    }
}

export function folderTarget(plan:FolderPlan,title:string) {
    return fileTarget(pathUtils.join(plan.path,'image.png'),title);
}
