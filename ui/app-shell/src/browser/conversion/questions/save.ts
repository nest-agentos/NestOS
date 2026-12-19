import {type StudyMetadata} from '@nestos/mdxeditor';
import {writeStudyMetadata} from '@nestos/mdxeditor/study';
import {randomUUID} from '@nestos/common';
import {registerStudyDocument} from '@nestos/mdx-adapter';
import {pathUtils,type FSNode,type IFileSystem} from '@nestos/vfs-core';
import {ConversionOutput,fileTarget} from '../files';
import {serialize,type Draft} from './draft';
export type Assets=(page:number,name:string)=>Promise<Blob|undefined>;
export interface SaveOptions {metadata?:StudyMetadata;title:string;each:boolean;cloze:boolean;rows:Draft[];path:string;customBody?:string}
interface Receipt {target:string;output:ConversionOutput;rows:Draft[];registered?:boolean}

export class BookWriter {
    private receipts:Receipt[]=[];
    get created(){return this.receipts.filter(r=>r.output.created).length;}
    constructor(private fs:IFileSystem, private sources:FSNode[],private asset:Assets,private signal:AbortSignal){}
    private prepare(options:SaveOptions){
        const {title,each,cloze,path,customBody}=options;
        const rows=options.rows.filter(d=>d.selected);
        if(!rows.length&&!customBody?.trim())throw new Error('OCR_CARD_BLANK');
        if(customBody!==undefined&&!each){
            const body=customBody.trim()+'\n';
            if(!body.trim())throw new Error('OCR_CARD_BLANK');
            const meta={...options.metadata,type:options.metadata?.type||'mistake-book'};
            if(cloze&&meta.type==='mistake-book')meta.type='cloze';
            const md=writeStudyMetadata(body,meta);
            this.receipts=[{target:fileTarget(path,title),output:new ConversionOutput([md],randomUUID()),rows:options.rows}];
            return;
        }
        const groups=each?rows.map(row=>[row]):[rows];
        this.receipts=groups.map((group,i)=>{
            const name=each?title.replace(/\.md$/i,'')+'-'+String(i+1).padStart(3,'0')+'.md':title;
            const target=fileTarget(path,name);
            const body=group.map(r=>serialize(r,cloze)).join('\n\n')+'\n';
            const meta={...options.metadata,type:options.metadata?.type||'mistake-book'};
            if(cloze&&meta.type==='mistake-book')meta.type='cloze';
            const md=writeStudyMetadata(body,meta);
            return {target,output:new ConversionOutput([md],randomUUID()),rows:group};
        });
    }
    private async figures({output,rows}:Receipt){
        const pageByAsset=new Map<string,number>();
        for(const row of rows)for(const match of serialize(row,false).matchAll(/!\[[^\]]*\]\(@asset\/([^()\/\\\r\n]+)\)/g))pageByAsset.set(match[1]!,row.page);
        for(const match of output.markdown.matchAll(/!\[[^\]]*\]\(@asset\/([^()\/\\\r\n]+)\)/g)){
            const name=match[1]!;
            if(output.figures.has(name))continue;
            const blob=await this.asset(pageByAsset.get(name)??rows[0]?.page??1,name);
            if(!blob)throw new Error('OCR_ASSET_FAILED');
            output.figures.set(name,new File([blob],name,{type:blob.type}));
        }
    }
    async save(options:SaveOptions) {
        if(!this.created){
            this.prepare(options);
            if(options.each){
                const nodes=await this.fs.driver.getChildren(pathUtils.dirname(options.path),{signal:this.signal});
                const taken=new Set(nodes.map(n=>n.path.toLowerCase()));
                if(this.receipts.some(r=>taken.has(r.target.toLowerCase())))throw new Error('EEXIST');
            }
        }
        for(const r of this.receipts){
            this.signal.throwIfAborted();
            if(r.registered)continue;
            if(!r.output.created)await this.figures(r);
            await r.output.save(this.fs,this.sources,r.target,r.output.markdown,this.signal);
            await registerStudyDocument(this.fs,r.target);
            r.registered=true;
        }
        return this.receipts[0]!.target;
    }
}
