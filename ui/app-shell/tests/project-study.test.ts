// @vitest-environment jsdom
import {afterEach,it,expect,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {ProjectStudyStore,studyCandidate} from '../src/projects/project-study-store';
import {ProjectStudy} from '../src/projects/project-study';
import {writeStudyMetadata} from '@nestos/mdxeditor/study';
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
it('skips study registration for Markdown tables while keeping cards in cells',()=>{
    const table='| A | B |\r\n| --- | :---: |\r\n| x | y |';
    expect(studyCandidate(table)).toBe(false);
    expect(studyCandidate('A | B\n:--- | ---:\n1 | 2')).toBe(false);
    expect(studyCandidate(table.replace(' x ',question))).toBe(true);
    expect(studyCandidate('---\nstudy: {}\n---\n'+table)).toBe(true);
    expect(studyCandidate(table+'\n:::card q')).toBe(true);
});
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
    const create=vi.fn(async(parent:string,name:string,_text:string)=>parent+'/'+name);
    const ctx={projects:{get:async()=>({name:'My project',path:'/test'}),workspaceAccess:()=> 'rw'} as any,
        files:{read} as any,signal:controller.signal,storage,open,create};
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
        const buttons=()=>[...document.querySelectorAll<HTMLButtonElement>('.project-study button')];
        buttons().find(button=>button.textContent==='新增 Anki 文件')!.click();
        const form=document.querySelector<HTMLFormElement>('.mdx-study-create form')!;
        form.querySelector<HTMLInputElement>('input[required]')!.value='新卡';
        form.querySelector<HTMLTextAreaElement>('.mdx-study-create__draft textarea')!.value=question;
        form.dispatchEvent(new Event('submit',{cancelable:true}));
        await vi.waitFor(()=>expect(form.textContent).toContain('已保存：新卡.md'));
        expect(create).toHaveBeenCalledWith(folderBrowserPath('/test')+'/@files','新卡.md',question);
        expect(await new ProjectStudyStore('one',storage).paths()).toContain('/workspace/新卡.md');
        buttons().find(button=>button.closest('dialog.mdx-study-create')&&button.textContent==='关闭')!.click();
        await vi.waitFor(()=>expect(document.querySelectorAll('.mdx-study__file-link')).toHaveLength(2));
        buttons().find(button=>button.textContent==='课本/quiz.md')!.click();
        await vi.waitFor(()=>expect(open).toHaveBeenCalledWith(folderBrowserPath('/test')+'/@files/课本/quiz.md'));
    }finally{
        controller.abort();
        Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal');
        Reflect.deleteProperty(HTMLDialogElement.prototype,'close');
    }
});
