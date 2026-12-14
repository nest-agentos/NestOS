import {getDocument, GlobalWorkerOptions, OPS, type PDFPageProxy} from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type {PageSource} from '@nestos/ocr';

const visual = new Set<number>([OPS.paintImageXObject,OPS.paintInlineImageXObject,OPS.paintImageMaskXObject,
    OPS.paintImageXObjectRepeat,OPS.paintImageMaskXObjectRepeat,OPS.shadingFill,OPS.constructPath]);

async function extract(page:PDFPageProxy, localOnly:boolean) {
    if (!localOnly) {
        const {fnArray,argsArray}=await page.getOperatorList();
        // A clip path describes page bounds, not visible artwork.
        if (fnArray.some((op,i)=>visual.has(op) && !(op===OPS.constructPath && argsArray[i]?.[0]===OPS.endPath))) return;
    }
    const {items} = await page.getTextContent();
    const lines:string[] = [];
    let line = '', x = 0, y = 0;
    for (const item of items) {
        if (!('str' in item)) continue;
        const left = item.transform[4], top = item.transform[5];
        const em = Math.max(1,item.height);
        if (line && Math.abs(y-top)>em*.45) {lines.push(line);line='';}
        if (line && left-x>em*.2 && !line.endsWith(' ')) line+=' ';
        line+=item.str;
        if (item.hasEOL) {lines.push(line);line='';}
        x=left+item.width; y=top;
    }
    const text = [...lines,line].join('\n').trim();
    return text.includes('\uFFFD') && !localOnly ? undefined : text;
}

async function render(page:PDFPageProxy,signal:AbortSignal): Promise<Blob> {
    const size=page.getViewport({scale:1});
    const viewport=page.getViewport({scale:Math.min(3,2400/Math.max(size.width,size.height))});
    const canvas=document.createElement('canvas');
    canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
    signal.throwIfAborted();
    const task=page.render({canvas,viewport});
    const cancel=()=>task.cancel();
    signal.addEventListener('abort',cancel,{once:true});
    try {
        await task.promise;
        return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>blob ? resolve(blob) : reject(new Error('OCR_ENCODE_FAILED'))));
    } finally {
        signal.removeEventListener('abort',cancel);
        canvas.width=canvas.height=0;
    }
}

export async function pdfSource(file:Blob,signal:AbortSignal):Promise<PageSource> {
    GlobalWorkerOptions.workerSrc=worker+"?module=1";
    const data=await file.arrayBuffer();
    signal.throwIfAborted();
    const task=getDocument({data,isEvalSupported:false,useWasm:false,verbosity:0});
    signal.addEventListener('abort',()=>{void task.destroy().catch(()=>{});},{once:true});
    const pdf=await task.promise.catch(error=>{
        throw new Error(error?.name==='PasswordException' ? 'OCR_PDF_PASSWORD':'OCR_PDF_INVALID');
    });
    const use=async <T>(n:number,fn:(page:PDFPageProxy)=>Promise<T>)=>{
        signal.throwIfAborted();
        const page=await pdf.getPage(n);
        try {return await fn(page);}
        finally {page.cleanup();}
    };
    return {count:pdf.numPages,text:(n,only)=>use(n,p=>extract(p,only)),image:(n,visit:AbortSignal=signal)=>use(n,p=>render(p,visit))};
}
