import {dropColor,openRaster} from '@nestos/ocr';

/** Use a temporary bitmap and leave the source and its original attachments intact. */
export async function filterImage(blob:Blob,signal:AbortSignal,preview=false){
    const raster=await openRaster(blob,signal);
    const canvas=document.createElement('canvas');
    try{
        if(preview)return await raster.preview(undefined,0,true);
        canvas.width=raster.source.width;canvas.height=raster.source.height;
        const ctx=canvas.getContext('2d');
        if(!ctx)throw new Error('OCR_CANVAS_UNAVAILABLE');
        ctx.drawImage(raster.source,0,0);
        dropColor(ctx);
        const result=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(
            b=>b?resolve(b):reject(new Error('OCR_ENCODE_FAILED')),blob.type,.95));
        signal.throwIfAborted();
        return result;
    }finally{raster.close();canvas.width=canvas.height=0;}
}
