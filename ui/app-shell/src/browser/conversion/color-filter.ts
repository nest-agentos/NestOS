import {openRaster} from '@nestos/ocr';

/** Use @nestos/image-parser adaptive spatial color clustering to remove colored annotations. */
export async function filterImage(blob:Blob,signal:AbortSignal,preview=false){
    const [{removeHandwriting},raster]=await Promise.all([import('@nestos/image-parser'),openRaster(blob,signal)]);
    const canvas=document.createElement('canvas');
    try{
        const sw=raster.source.width,sh=raster.source.height;
        const scale=preview?Math.min(1,1200/Math.max(sw,sh)):1;
        canvas.width=Math.max(1,Math.round(sw*scale));
        canvas.height=Math.max(1,Math.round(sh*scale));
        const ctx=canvas.getContext('2d');
        if(!ctx)throw new Error('OCR_CANVAS_UNAVAILABLE');
        ctx.drawImage(raster.source,0,0,canvas.width,canvas.height);
        const image=ctx.getImageData(0,0,canvas.width,canvas.height);
        removeHandwriting(image.data,canvas.width,canvas.height,signal);
        ctx.putImageData(image,0,0);
        const mime=blob.type==='image/png'||blob.type==='image/webp'?blob.type:'image/jpeg';
        const result=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(
            b=>b?resolve(b):reject(new Error('OCR_ENCODE_FAILED')),mime,preview?.86:.95));
        signal.throwIfAborted();
        return result;
    }finally{raster.close();canvas.width=canvas.height=0;}
}
