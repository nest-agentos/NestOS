import {missingFigure,paperMarkdown,paperRole,readPaper} from '../src/browser/conversion/questions/paper';
import {expect,it} from 'vitest';
import {splitSheets,pair,numbering,mergeRows,serialize,splitRow} from '../src/browser/conversion/questions/draft';
import {extractStudyCards} from '@nestos/mdxeditor/study';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {BookWriter} from '../src/browser/conversion/questions/save';
const sheet={page:1,name:'a.pdf',content:'1. Hello\nA\n2. World\n答案：B'};
it('keeps handwriting separate, pairs unique numbers and preserves continuation pages',()=>{
 const rows=splitSheets([{...sheet,blocks:[{kind:'printed',text:'1. Hello'},{kind:'handwriting',text:'A'}]},
    {...sheet,page:2,content:'解析：abc'}]);
 expect(rows[0]).toMatchObject({question:'Hello',attempt:'A',uncertain:true,pending:false});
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
 expect(()=>serialize({...d,answer:''},true)).toThrow('OCR_CARD_CLOZE');
});
it('resumes after an attachment failure without an extra document or premature registration',async()=>{
 const {manager}=await createVFS({rootBackend:new MemoryBackend()}),fs=await manager.openFileSystem('/');
 const source=await fs.driver.createFile({parentPath:'/',name:'a.md',content:'source'});
 const rows=splitSheets([{...sheet,content:'1. ![fig](@asset/x.png)\n2. text'}]);
 rows.forEach(r=>r.selected=true);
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
 expect(content).not.toContain('status="pending"');
 expect(extractStudyCards({kind:'document',title:'study',id:'/study.md'},{content,revision:'1'})).toHaveLength(2);
});
it('keeps whole fallback pages in the prompt even on an answer sheet and scopes each preview',()=>{
 const failed={...sheet,failed:true,content:'OCR_EMPTY\n![original](@asset/page-3.jpg)'};
 const [one,two,fallback]=splitSheets([sheet,failed],'answer');
 expect(one!.original).not.toContain('World');expect(two!.original).toContain('World');
 expect(fallback!.pending).toBe(false);
 expect(fallback!.question).toBe(failed.content);expect(fallback!.answer).toBe('');
});

it('preserves question numbers in unclassified OCR and keeps only explicit handwriting in my work',()=>{
    const name='周末卷答案.pdf',content='一、选择题（共2小题）\n1. First\n2. handwritten\n2. Second';
    const data={name,page:3,content,blocks:content.split('\n').map((text,i)=>({
        kind:i===2?'handwriting' as const:'uncertain' as const,text,
    }))};
    expect(paperRole(name,[data])).toBe('question');
    expect(paperRole(name,[{...data,content:'1. A\n2. B'}])).toBe('answer');
    for(const input of [[data],readPaper('中间稿.md',paperMarkdown([data]))]){
        const rows=splitSheets(input).filter(d=>d.number);
        expect(rows.map(d=>d.number)).toEqual(['1','2']);
        expect(rows[0]).toMatchObject({attempt:'2. handwritten',question:'First',uncertain:true});
        expect(rows[1]!.source).toContain('.pdf#page=3)');
    }
});
it('attaches figure captions to their own questions without making duplicate cards',()=>{
    const content='13. A\n![a](@asset/a.png)\n\n第13题\n![b](@asset/b.png)\n\n第15题\n14. B\n15. C';
    const rows=splitSheets([{...sheet,content}]);
    expect(rows.map(d=>d.number)).toEqual(['13','14','15']);
    expect(rows[0]!.question).not.toContain('b.png');
    expect(rows[2]!.question).toContain('b.png');
});
it('suggests bounded missing or clipped page-leading numbers and flags missing figures',()=>{
    const pages=['5. A','stem\nA. a\nB. b\nC. c\nD. d\n7. B\n22. C','3. 如图\n24. D'];
    const data=pages.map((content,i)=>({...sheet,page:i+1,content}));
    const rows=splitSheets(readPaper('a.md',paperMarkdown(data)));
    expect(rows.filter(r=>r.inferred).map(r=>r.number)).toEqual(['6','23']);
    expect(rows.filter(missingFigure).map(r=>r.number)).toEqual(['23']);
    expect(splitSheets([data[0]!,{...data[1]!,page:4}]).some(r=>r.inferred)).toBe(false);
});
it('does not resolve forged paper references outside the sibling directory or discard edits',()=>{
    const content=paperMarkdown([sheet]);
    for(const body of [content.replace('a.pdf','..%2Fa.pdf').replace('./a.pdf','./..%2Fa.pdf'),content+'\nextra']){
        expect(readPaper('a.md',body)).toEqual([{name:'a.md',page:1,content:body}]);
    }
});

it('starts with no questions selected, even with explicit error marks',()=>{
    const rows=splitSheets([{...sheet,content:'1. marked ✗\n2. unmarked'}]);
    expect(rows.map(r=>r.flag)).toEqual([true,false]);
    expect(rows.map(r=>r.selected)).toEqual([false,false]);
});
