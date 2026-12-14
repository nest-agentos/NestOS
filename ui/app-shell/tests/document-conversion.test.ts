import {it,expect,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {ConversionOutput,checkTarget,fileTarget,outputName} from '../src/browser/conversion/files';
import {conversionItem} from '../src/browser/conversion/entry';

async function fixture(){
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    const fs=await manager.openFileSystem('/');
    await fs.driver.createDirectory({name:'中文',parentPath:'/'});
    const source=await fs.driver.createFile({parentPath:'/中文',name:'试卷.v1.PDF',content:'source'});
    const target=fileTarget(source.path,outputName(source.path));
    return {fs,source,target,signal:new AbortController().signal};
}
it('offers the same action for images and PDFs only with a writable host',async()=>{
    const run=vi.fn(),item={id:'/t.PNG',type:'file',metadata:{}} as never;
    expect(conversionItem(item)).toBeUndefined();
    await conversionItem(item,run)?.onClick();
    expect(run).toHaveBeenCalledWith('/t.PNG');
    expect(conversionItem({id:'/data.pdf',type:'directory'} as never,run)?.id).toBe('convert-images');
    expect(conversionItem({id:'/data.txt',type:'file',metadata:{}} as never,run)).toBeUndefined();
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
