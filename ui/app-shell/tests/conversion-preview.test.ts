// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {SourcePreview} from '../src/browser/conversion/source-preview';

let dialog:HTMLDialogElement;
const revoke=vi.fn();
beforeEach(()=>{
    dialog=document.createElement('dialog');
    vi.stubGlobal('URL',{createObjectURL:vi.fn(()=>'blob:preview'),revokeObjectURL:revoke});
    Object.defineProperty(HTMLImageElement.prototype,'decode',{configurable:true,value:async()=>{}});
});
afterEach(()=>{
    vi.unstubAllGlobals();
    vi.clearAllMocks();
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
