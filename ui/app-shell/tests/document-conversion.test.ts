import {it,expect,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {ConversionOutput,checkTarget,fileTarget,outputName} from '../src/browser/conversion/files';
import {conversionActions} from '../src/browser/conversion/entry';

async function fixture(){
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    const fs=await manager.openFileSystem('/');
    await fs.driver.createDirectory({name:'中文',parentPath:'/'});
    const source=await fs.driver.createFile({parentPath:'/中文',name:'试卷.v1.PDF',content:'source'});
    const target=fileTarget(source.path,outputName(source.path));
    return {fs,source,target,signal:new AbortController().signal};
}
it('offers the same action for images and PDFs only with a writable host',async()=>{
    const run=vi.fn();
    const context=(id:string,kind:'file'|'directory')=>({target:{id,kind,label:id,parentId:null},selection:[],parent:null});
    const available=(id:string,kind:'file'|'directory')=>conversionActions(run).find(a=>a.state?.(context(id,kind)).visible);
    expect(conversionActions()).toHaveLength(0);
    await available('/t.PNG','file')!.run(context('/t.PNG','file'),new AbortController().signal);
    expect(run).toHaveBeenCalledWith('/t.PNG');
    expect(available('/data.pdf','directory')?.id).toBe('convert-images');
    expect(available('/data.txt','file')).toBeUndefined();
});
it('creates a sibling Markdown document and managed crop without replacing an existing file',async()=>{
    const {fs,source,target,signal}=await fixture();
    expect(target).toBe('/中文/试卷.v1.md');
    const result=new ConversionOutput(['Test',new File(['image'],'fig.png')],'op');
    await checkTarget(fs,target);
    expect(await result.save(fs,source,target,result.markdown,signal)).toBe(target);
    expect(await fs.meta.assets.listAssets(target)).toEqual(['op-fig.png']);
    expect(await fs.driver.readContent(source.path,{encoding:'utf-8'})).toBe('source');
    expect(await fs.driver.readContent(target,{encoding:'utf-8'})).toContain('@asset/op-fig.png');
    const second=new ConversionOutput(['B'],'another');
    await expect(second.save(fs,source,target,'B',signal)).rejects.toMatchObject({code:'EEXIST'});
    expect(await fs.driver.readContent(target,{encoding:'utf-8'})).toBe(result.markdown);
});
it('refuses traversal, stale sources and cancelled writes',async()=>{
    const {fs,source,target,signal}=await fixture();
    for (const s of ['../x.md','dir/a.md','b.png','.md'])expect(()=>fileTarget(source.path,s)).toThrow('OCR_FILENAME');
    const output=new ConversionOutput(['A'],'op');
    await expect(output.save(fs,source,target,'A',AbortSignal.abort())).rejects.toThrow();
    await fs.driver.writeContent(source.path,'edited source');
    await expect(output.save(fs,source,target,'A',signal)).rejects.toThrow('OCR_SOURCE_CHANGED');
    expect(await fs.driver.getNode(target)).toBeNull();
});

it('orders images naturally and excludes subfolders, unrelated files and occupied targets',async()=>{
    const {planFolder,folderTarget}=await import('../src/browser/conversion/folder');
    const {fs,signal}=await fixture();
    for(const name of ['题10.png','题1.png','题2.jpg','题2.md','题1.jpg','notes.txt']){
        await fs.driver.createFile({parentPath:'/中文',name,content:'img'});
    }
    await fs.driver.createDirectory({parentPath:'/中文',name:'sub'});
    await fs.driver.createFile({parentPath:'/中文/sub',name:'hidden.png',content:'img'});
    const plan=await planFolder(fs,'/中文',signal);
    expect(plan.images.map(item=>item.name)).toEqual(['题1.jpg','题1.png','题2.jpg','题10.png']);
    expect(plan.skipped).toEqual(['题2.jpg']);
    expect([...plan.targets.values()]).toEqual(['/中文/题1.md','/中文/题1.png.md','/中文/题10.md']);
    expect(folderTarget(plan,'中文.md')).toBe('/中文/中文.md');
});
it('continues remaining attachments after a partial save without recreating the document',async()=>{
    const {fs,source,target,signal}=await fixture();
    const result=new ConversionOutput(['body',new File(['data'],'a.png')],'id');
    const create=vi.spyOn(fs.driver,'createFile');
    const put=vi.spyOn(fs.meta.assets,'putAsset').mockRejectedValueOnce(new Error('EIO'));
    await expect(result.save(fs,source,target,result.markdown,signal)).rejects.toThrow('EIO');
    expect(result.created?.path).toBe(target);
    expect(await result.save(fs,source,target,result.markdown,signal)).toBe(target);
    expect(put).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
});

it('saves successful pages around a local scan and keeps its image in the target assetdir without OCR',async()=>{
    const {DocumentJob}=await import('@nestos/ocr');
    const {documentParts}=await import('../src/browser/conversion/partial');
    const {fs,source,target,signal}=await fixture();
    const recognize=vi.fn(),image=vi.fn(async()=>new Blob(['scan'],{type:'image/png'}));
    const job=new DocumentJob({mode:'local',pages:[1,2,3],recognize,
        source:{count:3,text:async n=>n===2?'':'page '+n,image}});
    await job.run(signal,()=>{});
    const result=new ConversionOutput(await documentParts(job,signal),'draft');
    await result.save(fs,source,target,result.markdown,signal);
    expect(result.markdown).toMatch(/page 1[\s\S]*OCR_EMPTY[\s\S]*@asset\/draft-original-2.png[\s\S]*page 3/);
    expect(await fs.meta.assets.getAssetDirPath(target)).toBe('/中文/_试卷.v1.md');
    expect(await fs.meta.assets.listAssets(target)).toEqual(['draft-original-2.png']);
    expect(image).toHaveBeenCalledExactlyOnceWith(2);
    expect(recognize).not.toHaveBeenCalled();
    expect(job.failed.get(2)).toBe('OCR_EMPTY');
});

it('never amends an edited draft or uploads replacement assets over it',async()=>{
    const {fs,source,target,signal}=await fixture();
    const prior=new ConversionOutput(['incomplete'],'id');
    await prior.save(fs,source,target,prior.markdown,signal);
    await fs.driver.writeContent(target,'hand edited');
    const next=new ConversionOutput([new File(['x'],'new.png')],'id');
    await expect(next.amend(fs,source,prior,signal)).rejects.toThrow('OCR_SOURCE_CHANGED');
    expect(await fs.driver.readContent(target,{encoding:'utf-8'})).toBe('hand edited');
    expect(await fs.meta.assets.listAssets(target)).toEqual([]);
});

it.each([true,false])('persists failed originals and retries just that image (combined=%s)',async combined=>{
    const {DocumentJob}=await import('@nestos/ocr');
    const {FolderJob,planFolder}=await import('../src/browser/conversion/folder');
    const {fs,signal}=await fixture();
    for(const name of ['1.png','2.png','3.png'])await fs.driver.createFile({name,parentPath:'/中文',content:'image'});
    const plan=await planFolder(fs,'/中文',signal),path=combined?'/中文/中文.md':'/中文/2.md';
    const calls:number[]=[];
    const run=vi.spyOn(DocumentJob.prototype,'run').mockImplementation(async function(this:InstanceType<typeof DocumentJob>){
        const i=this.options.pages[0]!;
        calls.push(i);
        if(i===2&&calls.length===2){this.failed.set(i,'OCR_EMPTY');return;}
        this.failed.clear();
        this.completed.set(i,['success '+i,new File(['crop'],'fig-'+i+'.png')]);
    });
    try{
        const job=new FolderJob({fs,plan,target:combined?path:undefined,operationId:'op',monochrome:false,recognize:vi.fn()});
        await job.run(signal,()=>{});
        expect(await fs.driver.readContent(path,{encoding:'utf-8'})).toContain('OCR_EMPTY');
        expect(await fs.meta.assets.getAssetDirPath(path)).toBe(combined?'/中文/_中文.md':'/中文/_2.md');
        const edits=new Map([[1,'manual first']]);
        await job.correct(edits,signal);
        expect(edits.size).toBe(0);
        const put=vi.spyOn(fs.meta.assets,'putAsset');
        await job.run(signal,()=>{});
        expect(put).toHaveBeenCalledOnce();
        expect(calls).toEqual([1,2,3,2]);
        expect(job.failures.size).toBe(0);
        const result=await fs.driver.readContent(path,{encoding:'utf-8'});
        expect(result).toContain('success 2');
        expect(result).not.toContain('OCR_EMPTY');
        const first=combined?result:await fs.driver.readContent('/中文/1.md',{encoding:'utf-8'});
        expect(first).toContain('manual first');
        await fs.driver.writeContent(path,'external');
        const pending=new Map([[2,'local']]);
        await expect(job.correct(pending,signal)).rejects.toThrow('OCR_SOURCE_CHANGED');
        expect(pending.get(2)).toBe('local');
        expect(await fs.driver.readContent(path,{encoding:'utf-8'})).toBe('external');
    }finally{run.mockRestore();}
});
