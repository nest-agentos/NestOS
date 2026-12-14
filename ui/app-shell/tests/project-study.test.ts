// @vitest-environment jsdom
import {afterEach,it,expect,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {ProjectStudyStore} from '../src/projects/project-study-store';
import {ProjectStudy} from '../src/projects/project-study';
import {writeStudyMetadata} from '@nestos/mdxeditor';
import {folderBrowserPath} from '@nestos/app-contracts';
import {adaptEditorOptions} from '@nestos/mdx-adapter';

const path='/workspace/课本/quiz.md';
const question='Capital --[id]Rome--';
const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{document.body.replaceChildren();vi.restoreAllMocks();for(const close of cleanups.splice(0))await close();});
async function setup(){
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    cleanups.push(()=>manager.dispose());
    const fs=await manager.openFileSystem('/');
    return vi.fn(async()=>fs);
}
it('keeps project membership separate from notes and other projects and restores grades after reenabling',async()=>{
    const storage=await setup(),index=new ProjectStudyStore('one',storage);
    await index.track(path,'```\n--code--\n```');
    expect(await index.paths()).toEqual([]);
    expect(await (await storage()).driver.exists('/.nestos')).toBe(false);
    await index.track(path,question);
    await index.store(path).set('card:id',{reviewCount:4});
    expect(await new ProjectStudyStore('one',storage).paths()).toEqual([path]);
    expect(await new ProjectStudyStore('two',storage).paths()).toEqual([]);
    expect(await (await storage()).driver.exists('/.nestos/cloze-srs.seq')).toBe(false);
    await index.track(path,writeStudyMetadata(question,{enabled:false}));
    expect(await index.paths()).toEqual([]);
    await index.track(path,writeStudyMetadata(question,{enabled:true}));
    expect(await new ProjectStudyStore('one',storage).store(path).get('card:id')).toEqual({reviewCount:4});
});
it('registers on acknowledged saves and resolves authorized project files from a fresh library without opening the editor',async()=>{
    const storage=await setup(),read=vi.fn(async()=>({kind:'text',content:question})),open=vi.fn(async()=>{});
    const controller=new AbortController();
    const ctx={projects:{get:async()=>({name:'My project',path:'/test'})} as any,files:{read} as any,signal:controller.signal,storage,open};
    const lib=new ProjectStudy(ctx),saveContent=vi.fn(async()=>{});
    const options=lib.editor('one',{initialContent:'note',contentFormat:'markdown',target:{kind:'file',path},
        hostContext:{saveContent} as any});
    const config=adaptEditorOptions(options);
    expect(storage).not.toHaveBeenCalled();
    saveContent.mockRejectedValueOnce(new Error('refused'));
    await expect(config.onSave!(question)).rejects.toThrow('refused');
    expect(storage).not.toHaveBeenCalled();
    await config.onSave!(question);
    expect(await new ProjectStudyStore('one',storage).paths()).toEqual([path]);
    Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value(){this.open=true;}});
    Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value(){this.open=false;this.dispatchEvent(new Event('close'));}});
    try{
        await new ProjectStudy(ctx).show('one');
        await vi.waitFor(()=>expect(document.querySelector('.mdx-study__file-link')).not.toBeNull());
        expect(read.mock.calls[0]?.[0]).toBe(folderBrowserPath('/test')+'/@files/课本/quiz.md');
        expect(open).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('导出 Anki');
        document.querySelector<HTMLButtonElement>('.mdx-study__file-link')!.click();
        await vi.waitFor(()=>expect(open).toHaveBeenCalledWith(folderBrowserPath('/test')+'/@files/课本/quiz.md'));
    }finally{
        controller.abort();
        Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal');
        Reflect.deleteProperty(HTMLDialogElement.prototype,'close');
    }
});
