import {WORKSPACE_PATH,clozeDocumentPrefix,parseClozeStorageKey,CLOZE_DOCUMENT_KEY,projectRelativePath} from '@nestos/app-contracts';
import {createModuleLogger,randomUUID,sha256HexSync} from '@nestos/common';
import {type ScopedPersistenceStore} from '@nestos/mdxeditor';
import type {IFileSystem} from '@nestos/vfs-core';

export type StudyStorage=()=>Promise<IFileSystem>;
const directory='/.nestos/project-study',log=createModuleLogger('project-study');
const valid=(path:string)=>path.startsWith(WORKSPACE_PATH+'/')&&/\.(md|mdx|markdown|mind)$/i.test(path)
    &&path.split('/').slice(1).every(part=>part&&!part.startsWith('.'));
export function studyCandidate(text:string){
    if (/^(?:\uFEFF?---[ \t]*\r?\n[\s\S]*?^study\s*:|:::card )/m.test(text)) return true;
    if (!text.includes('--')) return false;
    return text.split('\n').some(line => /--.+--/.test(line) && !tableDivider(line));
}
function tableDivider(line:string){
    if (!line.includes('|')) return false;
    return line.trim().replace(/^\||\|$/g,'').split('|').every(cell => /^:?-+:?$/.test(cell.trim()));
}
async function membership(path:string,content:string){
    const {extractStudyCards,readStudyMetadata}=await import('@nestos/mdxeditor/study');
    const meta=readStudyMetadata(content);
    if(meta?.enabled===false)return false;
    return !!meta||extractStudyCards({id:path,kind:'document',title:''},{content,revision:''}).length>0;
}
function code(error:unknown){
    const value=(error as {code?:string})?.code;
    return value&&/^[A-Z][A-Z0-9_]{0,70}$/.test(value)?value:'STUDY_INDEX_FAILED';
}

/** Per-user project index. The project file system never receives reviews or a copy of the source. */
export class ProjectStudyStore {
    private file:string;
    private loaded?:Promise<Map<string,unknown>>;
    private pending=Promise.resolve();
    constructor(projectId:string,private storage:StudyStorage){
        this.file=directory+'/'+sha256HexSync(projectId)+'.seq';
    }
    private async port(){
        const fs=await this.storage(),seq=fs.meta.seq;
        if(!seq)throw Object.assign(new Error(),{code:'STUDY_INDEX_UNAVAILABLE'});
        return {fs,seq};
    }
    private async read(){
        const {fs,seq}=await this.port(),values=new Map<string,unknown>();
        if(await fs.driver.exists(this.file))await seq.walkEntries(this.file,entry=>{
            values.set(entry.key,JSON.parse(entry.value));return true;
        });
        return values;
    }
    private snapshot(){
        return this.loaded??=this.read().catch(e=>{this.loaded=undefined;throw e;});
    }
    async paths(){
        await this.pending;
        this.loaded=undefined;
        const result:string[]=[];
        for(const [key,entry] of await this.snapshot()){
            const parsed=parseClozeStorageKey(key);
            if(parsed?.key===CLOZE_DOCUMENT_KEY&&entry&&valid(parsed.path))result.push(parsed.path);
        }
        return result.sort();
    }
    private async write(key:string,value?:unknown){
        const {fs,seq}=await this.port(),values=await this.snapshot();
        if(value===undefined){
            if(values.has(key))await seq.deleteEntry(this.file,key);
            values.delete(key);return;
        }
        if(!values.size&&!await fs.driver.exists(this.file)){
            try{await fs.driver.createFile({parentPath:directory,name:this.file.split('/').pop()!,type:'seqfile',recursive:true});}
            catch(e){if(code(e)!=='EEXIST')throw e;}
        }
        await seq.setEntry(this.file,key,JSON.stringify(value));
        values.set(key,value);
    }
    private persist(stage:string,task:()=>Promise<void>){
        const operationId=randomUUID(),start=performance.now();
        const work=this.pending.then(task);
        this.pending=work.then(()=>log.info('study.project',{operationId,stage,result:'success',durationMs:performance.now()-start}),
            error=>log.warn('study.project',{operationId,stage,result:'failure',code:code(error),durationMs:performance.now()-start}));
        return work;
    }
    track(path:string,text:string){
        if(!valid(path))return Promise.resolve();
        return this.persist('register',async()=>{
            const key=clozeDocumentPrefix(path)+CLOZE_DOCUMENT_KEY;
            const enabled=studyCandidate(text)&&await membership(path,text);
            if(!!(await this.snapshot()).get(key)!==enabled)await this.write(key,enabled||undefined);
        });
    }
    store(path:string,active=()=>true):ScopedPersistenceStore{
        const prefix=()=>{projectRelativePath(path);return clozeDocumentPrefix(path);};
        return {
            updateDocumentPath:next=>{path=next;},
            get:async key=>active()?(await this.snapshot()).get(prefix()+key):undefined,
            entries:async(key='')=>{
                if(!active())return [];
                const id=prefix();
                return [...await this.snapshot()].filter(([k])=>k.startsWith(id+key)&&k!==id+CLOZE_DOCUMENT_KEY)
                    .map(([k,v])=>[k.slice(id.length),v]);
            },
            set:(key,value)=>{const id=prefix()+key;return this.persist('grade',()=>this.write(id,value));},
            remove:key=>{const id=prefix()+key;return this.persist('remove',()=>this.write(id));},
        };
    }
}
