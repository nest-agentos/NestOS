// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {SourcePreview} from '../src/browser/conversion/source-preview';

let dialog:HTMLDialogElement;
const revoke=vi.fn();
beforeEach(()=>{
    dialog=document.createElement('dialog');
    Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value(){this.open=true;}});
    Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value(){this.open=false;}});
    vi.stubGlobal('URL',{createObjectURL:vi.fn(()=>'blob:preview'),revokeObjectURL:revoke});
    Object.defineProperty(HTMLImageElement.prototype,'decode',{configurable:true,value:async()=>{}});
});
afterEach(()=>{
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype,'close');
    Reflect.deleteProperty(HTMLImageElement.prototype,'decode');
});

it('loads only selected items and discards late responses after navigation or close',async()=>{
    const life=new AbortController();
    let finish!:(blob:Blob)=>void;
    const image=vi.fn((i:number,_signal:AbortSignal)=>i===1?new Promise<Blob>(r=>finish=r):Promise.resolve(new Blob(['2'])));
    const view=new SourcePreview(dialog,{count:150,name:i=>'page '+i,image},life.signal,'test');
    expect(image).toHaveBeenCalledOnce();
    view.show(128);
    expect(image.mock.calls[0]![1].aborted).toBe(true);
    finish(new Blob(['1']));
    await vi.waitFor(()=>expect(dialog.querySelector('img')?.alt).toBe('page 128'));
    view.show(128);view.show(200);
    expect(image).toHaveBeenCalledTimes(2);
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    life.abort();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
    expect(dialog.querySelector('img')).toBeNull();
});
it('allows retry after a preview read error',async()=>{
    const life=new AbortController();
    const image=vi.fn().mockRejectedValueOnce(new Error('EIO')).mockResolvedValue(new Blob());
    new SourcePreview(dialog,{count:1,name:()=> 'photo',image},life.signal,'test');
    await vi.waitFor(()=>expect(dialog.textContent).toContain('EIO'));
    dialog.querySelector<HTMLButtonElement>('.document-conversion__canvas button')!.click();
    await vi.waitFor(()=>expect(dialog.querySelector('img')?.alt).toBe('photo'));
    life.abort();
});

it('switches between a rendered page and its editable Markdown without losing other pages',async()=>{
    const {Proofreader}=await import('../src/browser/conversion/proofreader');
    const life=new AbortController();
    const proof=new Proofreader(life.signal,'test',async()=>undefined,vi.fn());
    const field=proof.panel.querySelector('textarea')!;
    const output=proof.panel.querySelector<HTMLElement>('.document-conversion__render')!;
    const [render,edit]=proof.panel.querySelectorAll('button');
    proof.show(new Map([[1,'first'],[3,'third']]));
    expect(field.hidden).toBe(true);
    expect(render!.getAttribute('aria-pressed')).toBe('true');
    edit!.click();
    expect(output.hidden).toBe(true);
    field.value='**updated**';
    field.dispatchEvent(new Event('input'));
    proof.select(2);
    expect(field.hidden&&output.hidden).toBe(true);
    proof.select(3);
    expect(field.value).toBe('third');
    proof.select(1);
    expect(field.value).toBe('**updated**');
    render!.click();
    await vi.waitFor(()=>expect(output.querySelector('strong')?.textContent).toBe('updated'));
    expect(proof.content).toBe('**updated**\n\nthird');
    life.abort();
});

it('jumps to the second identical line, table row, list item, figure, code and formula by source position',async()=>{
    const {Proofreader}=await import('../src/browser/conversion/proofreader');
    const life=new AbortController();
    const proof=new Proofreader(life.signal,'test',async()=>undefined,vi.fn());
    document.body.append(proof.panel);
    const text=['# title','','same','same','','| A | B |','|---|---|','| x | y |','| x | y |','',
        '- same','- same','','![chart](@asset/figure.png)','','~~~','code','code','~~~','','$$x+1$$'].join('\n');
    proof.show(new Map([[1,text]]));
    const field=proof.panel.querySelector('textarea')!;
    const output=proof.panel.querySelector<HTMLElement>('.document-conversion__render')!;
    await vi.waitFor(()=>expect(output.querySelector('table')).toBeTruthy());
    for(const line of [3,8,11,13,17,20]){
        const node=output.querySelector<HTMLElement>('[data-source-line="'+line+'"]')!;
        expect(node).toBeTruthy();
        (node.firstElementChild??node).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
        expect(document.activeElement).toBe(field);
        expect(field.selectionStart).toBe(text.split('\n').slice(0,line).join('\n').length+1);
        proof.panel.querySelector('button')!.click();
    }
    life.abort();proof.panel.remove();
});

vi.mock('../src/browser/conversion/pdf-source',()=>({
    pdfSource:async()=>({count:2,image:async()=>new Blob(),text:async(n:number)=>n+'. Example'}),
}));

async function openConversion(path:string,study:boolean,signal:AbortSignal){
    const {convertDocument}=await import('../src/browser/conversion/dialog');
    const source={path,name:path.slice(1),metadata:{},type:'file'};
    const driver={getNode:vi.fn(async()=>source),readContent:vi.fn(async()=>new Uint8Array(2))};
    await convertDocument({path,signal,study,fs:{driver,viewId:'test'},ocr:{documentService:vi.fn()},
        open:vi.fn(),refresh:vi.fn()} as unknown as import('../src/browser/conversion/dialog').Host);
    return document.querySelector<HTMLDialogElement>('dialog.document-conversion')!;
}

it.each(['/exam.pdf','/exam.jpg'])('shows study and recognition controls without expanding a menu for %s',async path=>{
    const {t}=await import('@nestos/common');
    const life=new AbortController();
    try {
        const view=await openConversion(path,true,life.signal);
        const fields=view.querySelector('fieldset')!;
        expect(fields.querySelector('details')).toBeNull();
        const filter=view.querySelector<HTMLLabelElement>('.document-conversion__original .conversion-preview-filter')!;
        expect(filter.textContent).toContain(t('convert.color'));
        const mono=filter.querySelector<HTMLInputElement>('input[type=checkbox]')!;
        const book=fields.querySelector<HTMLInputElement>('input[type=checkbox]')!;
        expect(book.closest('label')?.textContent).toContain(t('convert.cards.paperMode'));
        expect(book.checked).toBe(false);
        const tools=view.querySelector('.conversion-image-tools');
        if(path.endsWith('.jpg')){
            expect(tools?.querySelectorAll('button')).toHaveLength(5);
            expect(tools?.querySelectorAll('button:disabled')).toHaveLength(2);
            return;
        }
        expect(tools).toBeNull();
        book.click();
        expect(mono.checked).toBe(false);
        const mode=fields.querySelector('select')!;
        mode.value='local';
        mode.dispatchEvent(new Event('change'));
        expect(fields.querySelector('input:not([type=checkbox])')).toBeTruthy();
        view.querySelector<HTMLButtonElement>('footer > button:last-child')!.click();
        await vi.waitFor(()=>expect(view.querySelector('footer > button:last-child')?.textContent).toBe(t('convert.cards.next')));
    } finally {life.abort();}
});

it('keeps split and merge actions directly below the question across edits',async()=>{
    const {showBook}=await import('../src/browser/conversion/questions/dialog');
    const {t}=await import('@nestos/common');
    const life=new AbortController();
    try{
        const host={path:'/exam.jpg',signal:life.signal,fs:{}} as Parameters<typeof showBook>[0];
        showBook(host,{sources:[],sheets:[{name:'exam.jpg',page:1,content:'1. first\n2. second'}],
            asset:async()=>undefined,image:async()=>new Blob()});
        const book=document.querySelector('.question-book')!;
        const tools=()=>book.querySelector('.book-split-tools')!;
        const question=()=>book.querySelector<HTMLTextAreaElement>('textarea[data-field=question]')!;
        expect(question().closest('label')?.nextElementSibling).toBe(tools());
        expect(tools().closest('details')).toBeNull();
        const click=(title:string)=>Array.from(tools().querySelectorAll('button')).find(b=>b.textContent===title)!.click();
        click(t('convert.cards.merge'));
        expect(question().value).toContain('second');
        click(t('convert.cards.undo'));
        expect(question().value).toBe('first');
    }finally{life.abort();}
});

it('keeps ordinary image conversion available without study capabilities',async()=>{
    const life=new AbortController();
    try {
        const view=await openConversion('/photo.jpg',false,life.signal);
        expect(view.querySelectorAll('.document-conversion__original input[type=checkbox]')).toHaveLength(1);
        expect(view.querySelector('fieldset details')).toBeNull();
    } finally {life.abort();}
});

it('exposes the media conversion action directly only for writable files',async()=>{
    const {mediaHeader,conversionActions}=await import('../src/browser/conversion/entry');
    const run=vi.fn(),item={type:'file',id:'/paper.pdf'} as Parameters<typeof mediaHeader>[1];
    const {contentActionButtons}=await import('@nestos/vfs-ui');
    const buttons=(readOnly:boolean)=>contentActionButtons(conversionActions(run),()=>({
        target:{id:item.id,kind:'file',label:item.id,parentId:null,readOnly},selection:[],parent:null,
    }),new AbortController().signal,vi.fn()).buttons.filter(b=>!b.hidden);
    const container=document.createElement('div');
    mediaHeader(container,item,buttons(false));
    container.querySelector<HTMLButtonElement>('header > button[data-action=convert-markdown]')!.click();
    expect(run).toHaveBeenCalledWith(item.id);
    const readonly=document.createElement('div');
    mediaHeader(readonly,item,buttons(true));
    expect(readonly.querySelector('button')).toBeNull();
});

it('lists the mistake book alongside both Markdown outputs for a folder',async()=>{
    const {convertFolder}=await import('../src/browser/conversion/folder-dialog');
    const life=new AbortController(),file={path:'/files/1.png',name:'1.png',type:'file',metadata:{}};
    const driver={getNode:async()=>file,getChildren:async()=>[file],readContent:async()=>new Uint8Array(2)};
    const fs={driver,capabilitiesAt:async()=>({readonly:false})};
    try {
        await convertFolder({path:'/files',signal:life.signal,study:true,fs} as unknown as import('../src/browser/conversion/dialog').Host);
        const view=document.querySelector('dialog.document-conversion')!;
        const modes=view.querySelectorAll<HTMLInputElement>('input[type=radio]');
        expect(Array.from(modes,m=>m.value)).toEqual(['combined','multiple','book']);
        expect(modes[0]!.checked).toBe(true);
        modes[2]!.click();
        expect(view.querySelector<HTMLInputElement>('header input')!.hidden).toBe(true);
        modes[0]!.click();
        expect(view.querySelector<HTMLInputElement>('header input')!.hidden).toBe(false);
    } finally {life.abort();}
});

it('switches review images locally without reselecting the page or changing the OCR setting',async()=>{
    const life=new AbortController(),raw=new Blob(['raw']),clean=new Blob(['clean']);
    const filter=vi.spyOn(await import('../src/browser/conversion/color-filter'),'filterImage').mockResolvedValue(clean);
    const image=vi.fn(async()=>raw),onSelect=vi.fn();
    try{
        const view=new SourcePreview(dialog,{count:2,name:String,image,onSelect},life.signal,'test');
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenCalledWith(raw));
        const panel=dialog.querySelector<HTMLElement>('.conversion-preview-mode')!;
        expect(panel.hidden).toBe(true);
        view.previewMode(true,true);
        expect(panel.hidden).toBe(false);
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenLastCalledWith(clean));
        const [original,filtered]=panel.querySelectorAll('button');
        original!.click();
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenLastCalledWith(raw));
        expect(image).toHaveBeenCalledOnce();
        expect(onSelect).toHaveBeenCalledOnce();
        view.show(2);
        expect(original!.getAttribute('aria-pressed')).toBe('true');
        view.previewMode(true);
        expect(panel.hidden).toBe(true);
        expect(filtered!.getAttribute('aria-pressed')).toBe('true');
    }finally{life.abort();filter.mockRestore();}
});

it('keeps the book output filter and crop selection when viewing the original',async()=>{
    const {Originals}=await import('../src/browser/conversion/questions/preview');
    const life=new AbortController(),raw=new Blob(['raw']),clean=new Blob(['clean']);
    const filter=vi.spyOn(await import('../src/browser/conversion/color-filter'),'filterImage').mockResolvedValue(clean);
    const image=vi.fn(async()=>raw);
    try{
        const book=new Originals(life.signal,async()=>undefined,image);
        book.monochrome=true;
        await book.show({name:'exam',page:1,content:''},vi.fn());
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenLastCalledWith(clean));
        const frame=book.panel.querySelector('.book-image')!;
        const [original,filtered]=book.panel.querySelectorAll<HTMLButtonElement>('.conversion-preview-mode button');
        original!.click();
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenLastCalledWith(raw));
        expect(book.monochrome).toBe(true);
        expect(book.panel.querySelector('.book-image')).toBe(frame);
        filtered!.click();
        await vi.waitFor(()=>expect(URL.createObjectURL).toHaveBeenLastCalledWith(clean));
        expect(image).toHaveBeenCalledOnce();
    }finally{life.abort();filter.mockRestore();}
});
