// @vitest-environment jsdom
import {Blob} from 'node:buffer';
import {localReference} from '../src/browser/reference-viewer';
import {expect,it,vi} from 'vitest';
import {DocumentJob} from '@nestos/ocr';
import {PageDraft} from '../src/browser/conversion/page-draft';
import {methods,pdfModes,guidance} from '../src/browser/conversion/page-methods';

it.each([true,false])('defaults to the best supported PDF method without uploading (native = %s)',async native=>{
    const recognize=vi.fn(),recognizePages=vi.fn();
    const service={readSettings:async()=>({connectionId:'a'}),connections:async()=>[
        {connection:{id:'a',name:'A'},native,available:true},
        {connection:{id:'b',name:'B'},native:true,available:false},
    ],recognize,recognizePages};
    const options=await methods({documentService:async()=>service} as never);
    const select=document.createElement('select');
    pdfModes(select,options);
    expect(options.choices).toHaveLength(1);
    expect(select.value).toBe(native?'pdf':'ocr');
    expect(select.selectedOptions[0]!.text).toContain('质量优先');
    expect(select.querySelector<HTMLOptionElement>('option[value=pdf]')!.disabled).toBe(!native);
    expect(guidance('local',options)).toContain('不上传');
    expect(guidance(select.value,options)).toContain('计费');
    expect(recognize).not.toHaveBeenCalled();expect(recognizePages).not.toHaveBeenCalled();
});
it('restores staged page records and human edits only for the matching file',async()=>{
    const file=new Blob(['mock']),path='/input.pdf',scope='test';
    const draft=new PageDraft(scope,path,file),signal=new AbortController().signal;
    const source={count:2,text:vi.fn().mockResolvedValueOnce('first').mockResolvedValue(''),image:vi.fn()};
    const job=new DocumentJob({source,mode:'local',pages:[1,2],recognize:vi.fn()});
    await job.run(signal,vi.fn());
    const correction={spec:{version:1,selection:{kind:'none'}},resize:{mode:'max-edge',maxEdge:1024}} as const;
    await draft.save(job,'op','q.md',2,new Map([[1,'corrected']]),false,correction);
    const next=new PageDraft(scope,path,file),stale=new PageDraft(scope,path,new Blob(['different']));
    await Promise.all([next.load(),stale.load()]);
    expect(stale.data).toBeUndefined();
    expect(next.data?.correction).toEqual(correction);
    expect(next.data?.edits).toEqual([[1,'corrected']]);
    const resumed=new DocumentJob({...job.options});
    for(const [page,record] of next.data!.pages)resumed.apply(page,await resumed.materialize(page,record,signal));
    expect(resumed.completed.get(1)).toEqual(['first']);
    expect(resumed.failed.get(2)).toBe('OCR_EMPTY');
    expect(source.text).toHaveBeenCalledTimes(2);
    expect(job.options.recognize).not.toHaveBeenCalled();
    await next.clear();
});
it('omits skipped pages and keeps pasted formulas and page order for export',async()=>{
    const {documentParts}=await import('../src/browser/conversion/partial');
    const signal=new AbortController().signal,sheets=new Map<number,string>();
    const job=new DocumentJob({source:{count:3,image:vi.fn()},mode:'ocr',pages:[1,2,3],recognize:vi.fn()});
    job.apply(1,job.manual(1,'$x^2$'));
    job.apply(2,job.skip(2));
    job.apply(3,job.manual(3,'last'));
    expect(await documentParts(job,signal,{id:'test',sheets})).toEqual(['$x^2$','last']);
    expect([...sheets.keys()]).toEqual([1,3]);
    expect(job.options.source.image).not.toHaveBeenCalled();
    expect(job.options.recognize).not.toHaveBeenCalled();
});
it('navigates an open PDF to a validated page fragment',async()=>{
    const {MediaViewerEditor}=await import('../src/browser/MediaViewerEditor');
    const editor=new MediaViewerEditor('application/pdf');
    const view=document.createElement('div');
    await editor.init(view,'data:application/pdf;base64,JVBERg==');
    await editor.navigateTo({elementId:'page=4'});
    await editor.navigateTo({elementId:'page=0&other=1'});
    expect(view.querySelector('iframe')!.src).toMatch(/#page=4$/);
    await editor.destroy();
});
it.each([false,true])('reuses the initial color filter on page retries (%s)',async monochrome=>{
    const {redoPage}=await import('../src/browser/conversion/page-redo');
    const job=new DocumentJob({source:{count:2,image:vi.fn()},mode:'ocr',pages:[2],monochrome,recognize:vi.fn()});
    const preview=vi.spyOn(job,'preview').mockRejectedValue(new Error('OCR_EMPTY'));
    const life=new AbortController();
    const dialogs=HTMLDialogElement.prototype;
    const show=dialogs.showModal,close=dialogs.close;
    dialogs.showModal=dialogs.close=()=>{};
    try{
        const done=redoPage({job,page:2,signal:life.signal,id:'test',text:'',edited:false,asset:async()=>undefined,ocr:{} as never});
        const modal=document.querySelector('dialog.page-redo')!;
        expect(modal.querySelector('input[type=checkbox]')).toBeNull();
        modal.querySelector<HTMLButtonElement>('footer button:last-child')!.click();
        expect(preview).toHaveBeenCalledWith(2,'ocr',expect.anything(),expect.objectContaining({monochrome}));
        life.abort();await done;
    }finally{life.abort();dialogs.showModal=show;dialogs.close=close;}
});

it('resolves local source pages without following external paths',()=>{
    const doc='/dev/book.md';
    expect(localReference(doc,'./%E8%AF%95%E5%8D%B7.pdf#page=4')).toEqual({path:'/dev/试卷.pdf',page:4,pdf:true});
    for(const href of ['a.pdf#page=0','..%2Fx.pdf','javascript:x.pdf','https://example.com/x.pdf'])
        expect(localReference(doc,href)).toBeUndefined();
});
