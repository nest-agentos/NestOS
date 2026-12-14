import {expect,it} from 'vitest';
import {splitSheets,pair,numbering,mergeRows,serialize,splitRow} from '../src/browser/conversion/questions/draft';
import {extractStudyCards} from '@nestos/mdxeditor';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {BookWriter} from '../src/browser/conversion/questions/save';
const sheet={page:1,name:'a.pdf',content:'1. Hello\nA\n2. World\n答案：B'};
it('keeps handwriting separate, pairs unique numbers and preserves continuation pages',()=>{
 const rows=splitSheets([{...sheet,blocks:[{kind:'printed',text:'1. Hello'},{kind:'handwriting',text:'A'}]},
    {...sheet,page:2,content:'解析：abc'}]);
 expect(rows[0]).toMatchObject({question:'Hello',attempt:'A',uncertain:true,pending:true});
 mergeRows(rows[1]!,rows[2]!);
 expect(rows[1]!.explanation).toBe('abc');
 const other=splitSheets([{...sheet,content:'1. C\n2. D'}],'answer');
 expect(pair(rows,other,'answer')).toBe(1);expect(rows[1]!.answer).toBe('B');
 const duplicates=splitSheets([{...sheet,content:'1. ok\n1. no\n3. three'}]);
 expect(numbering(duplicates).missing).toEqual([2]);
 expect(pair(duplicates,other,'answer')).toBe(0);
});
it('retains the shared stem and creates independent IDs for numbered parts',()=>{
 const d=splitSheets([{...sheet,content:'1. stem ![x](@asset/x.png)\n(1) foo\n(2) bar\n答案：(1) x (2) y'}])[0]!;
 const parts=splitRow(d);
 expect(parts.map(r=>r.answer)).toEqual(['x','y']);
 expect(parts[1]!.question).toContain('@asset/x.png');
 expect(new Set(parts.map(r=>r.id)).size).toBe(2);
 expect(()=>serialize(d,true)).toThrow('OCR_CARD_CLOZE');
});
it('resumes after an attachment failure without an extra document or premature registration',async()=>{
 const {manager}=await createVFS({rootBackend:new MemoryBackend()}),fs=await manager.openFileSystem('/');
 const source=await fs.driver.createFile({parentPath:'/',name:'a.md',content:'source'});
 const rows=splitSheets([{...sheet,content:'1. ![fig](@asset/x.png)\n2. text'}]);
 const writer=new BookWriter(fs,[source],async()=>new Blob(['image']),new AbortController().signal);
 const options={title:'study.md',each:false,cloze:false,path:source.path,rows};
 const put=fs.meta.assets.putAsset.bind(fs.meta.assets);
 let first=true;
 fs.meta.assets.putAsset=async(...args)=>{if(first){first=false;throw Error('EIO');}return put(...args);};
 await expect(writer.save(options)).rejects.toThrow('EIO');
 expect(writer.created).toBe(1);
 expect(await fs.driver.exists('/.nestos/cloze-srs.seq')).toBe(false);
 await writer.save(options);
 expect(await fs.driver.exists('/.nestos/cloze-srs.seq')).toBe(true);
 const content=await fs.driver.readContent('/study.md',{encoding:'utf-8'});
 expect(extractStudyCards({kind:'document',title:'study',id:'/study.md'},{content,revision:'1'})).toHaveLength(2);
});
it('keeps whole fallback pages in the prompt even on an answer sheet and scopes each preview',()=>{
 const failed={...sheet,failed:true,content:'OCR_EMPTY\n![original](@asset/page-3.jpg)'};
 const [one,two,fallback]=splitSheets([sheet,failed],'answer');
 expect(one!.original).not.toContain('World');expect(two!.original).toContain('World');
 expect(fallback!.pending).toBe(true);
 expect(fallback!.question).toBe(failed.content);expect(fallback!.answer).toBe('');
});
