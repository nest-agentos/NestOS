import {ConversionOutput} from './files';
import {t} from '@nestos/common';
import {recognitionCode,type DocumentJob,type Part} from '@nestos/ocr';

function original(image:Blob,index:number) {
    const format=image.type.split('/')[1];
    const ext=format && /^(png|jpeg|webp|bmp|avif|gif)$/.test(format)?format:'png';
    return new File([image],'original-'+index+'.'+ext,{type:image.type});
}

/** A missing recognition result must keep its position without counting as recognized. */
export async function pageParts(job:DocumentJob,index:number,signal:AbortSignal):Promise<Part[]> {
    signal.throwIfAborted();
    const completed=job.completed.get(index);
    if(completed)return completed;
    const code=job.failed.get(index);
    if(!code)throw new Error('OCR_INCOMPLETE');
    const note='> '+t('convert.unrecognized',{index,code});
    try {
        const image=await job.options.source.image(index);
        signal.throwIfAborted();
        return [note,original(image,index)];
    }catch(error){
        signal.throwIfAborted();
        return [note+' '+t('convert.originalMissing')+' ('+recognitionCode(error)+')'];
    }
}

export async function documentParts(job:DocumentJob,signal:AbortSignal,review?:{sheets:Map<number,string>;id:string}) {
    const parts:Part[]=[];
    for(const index of job.options.pages){
        if(job.skipped(index))continue;
        const page=await pageParts(job,index,signal);
        if(review)review.sheets.set(index,new ConversionOutput(page,review.id).markdown);
        parts.push(...page);
    }
    return parts;
}
