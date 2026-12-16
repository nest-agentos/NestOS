import type {Correction} from './image-correction';
import {sha256Hex} from '@nestos/common';
import {type DocumentJob,type DocumentMode,type PageRecord} from '@nestos/ocr';
import {FileRecoveryStore} from '../../persistence/file-recovery-store';

interface ReviewState {
    correction?:Correction;
    operationId:string;title:string;page:number;edits:[number,string][];
    paper?:boolean;mode:DocumentMode;monochrome?:boolean;pages:[number,PageRecord][];
}
export class PageDraft {
    private store:FileRecoveryStore;
    private base?:string;
    data?:ReviewState;
    constructor(scope:string,path:string,private file:Blob){
        this.store=new FileRecoveryStore('conversion:'+scope,path);
    }
    private async digest(){
        return this.base??=await sha256Hex(await this.file.arrayBuffer());
    }
    async load(){
        const entry=await this.store.read();
        if(!entry||entry.base!==await this.digest())return;
        const value=JSON.parse(entry.text) as ReviewState;
        if(!Array.isArray(value.pages)||!value.pages.length||!Array.isArray(value.edits))return;
        if(!/^[\w-]+$/.test(value.operationId))return;
        this.data=value;
    }
    async save(job:DocumentJob,operationId:string,title:string,page:number,edits:Map<number,string>,paper=false,correction?:Correction){
        const {mode,monochrome}=job.options;
        const pages=job.options.pages.map<[number,PageRecord]>(i=>{
            const {method,layout,code,monochrome}=job.snapshot(i);
            return [i,{method,layout,code,monochrome}];
        });
        const data:ReviewState={correction,paper,operationId,title,page,mode,monochrome,pages,edits:[...edits]};
        await this.store.write({base:await this.digest(),text:JSON.stringify(data),savedAt:Date.now()});
        this.data=data;
    }
    async clear(){
        if(!this.data)return;
        await this.store.clear();this.data=undefined;
    }
}
