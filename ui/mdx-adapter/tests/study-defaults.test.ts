import {it,expect,vi} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {extractStudyCards, writeStudyMetadata} from '@nestos/mdxeditor/study';
import {studyFolder,saveStudyFolder,studyFolderMap} from '../src/study-defaults';
import {studyIndex} from '../src/study-index';
import {createStudyHost} from '../src/study';
it('persists defaults in directory metadata and detects concurrent edits without overwriting other metadata',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),signal=new AbortController().signal;
        await fs.driver.createDirectory({parentPath:'/',name:'a'});
        await fs.driver.createDirectory({parentPath:'/a',name:'b'});
        await fs.driver.updateMetadata('/a',{other:1});
        const parent=await studyFolder(fs,'/a');
        await saveStudyFolder(fs,parent,{grade:'7',student:'A',tags:['math']},signal);
        expect((await fs.driver.getNode('/a'))?.metadata.other).toBe(1);
        await expect(saveStudyFolder(fs,parent,{grade:'9'},signal)).rejects.toMatchObject({code:'STUDY_DIRECTORY_CHANGED'});
        const child=await studyFolder(fs,'/a/b');
        expect(child.inherited.grade).toBe('7');
        await saveStudyFolder(fs,child,{subject:'Math',grade:'8',tags:['math','algebra']},signal);
        const read=vi.spyOn(fs.driver,'getNodes');
        const result=await studyFolderMap(fs,['/a/b/one.md','/a/b/two.md']);
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.get('/a/b/one.md')).toEqual({subject:'Math',grade:'8',student:'A',tags:['math','algebra']});
    }finally{await manager.dispose();}
});
it('registers declared documents and preserves stored grades across disable and enable',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),index=studyIndex(fs),path='/a.md';
        const host=createStudyHost(fs,async()=>{});
        const text=writeStudyMetadata('notes',{subject:'History'});
        await fs.driver.createFile({parentPath:'/',name:'a.md',content:text});
        await index.update(path,true);
        expect(await host.list()).toHaveLength(1);
        const change=async(enabled:boolean)=>{
            await fs.driver.writeContent(path,writeStudyMetadata(text+'\n--[k]x--',{enabled}));
            await index.refreshSaved(path,true);
        };
        await change(true);await host.store(path).set('card:k',{reviewCount:5});
        await change(false);expect(await host.list()).toEqual([]);
        await change(true);
        const entry=(await host.list())[0]!;
        expect(extractStudyCards(entry,await host.read(path))[0]?.locator).toBe('k');
        expect(await host.store(path).get('card:k')).toEqual({reviewCount:5});
    }finally{await manager.dispose();}
});
