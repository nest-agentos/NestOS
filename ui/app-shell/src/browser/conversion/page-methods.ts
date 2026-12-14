import {t} from '@nestos/common';
import type {OcrConfigurationControls} from '../../configuration/ocr-controls';

export interface Choice {id:string;label:string;native:boolean}
export interface Methods {choices:Choice[];current?:Choice;known:boolean}

export async function methods(ocr:OcrConfigurationControls):Promise<Methods>{
    try{
        const service=await ocr.documentService();
        const [settings,all]=await Promise.all([service.readSettings(),service.connections()]);
        const choices=all.filter(c=>c.available).map(c=>({
            id:c.connection.id,native:!!c.native,
            label:[c.connection.name,t(c.native?'convert.native':'convert.vision'),c.modelId,
                c.connection.id===settings.connectionId?t('convert.defaultMark'):''].filter(Boolean).join(' · '),
        }));
        return {choices,current:choices.find(c=>c.id===settings.connectionId),known:true};
    }catch{return {choices:[],known:false};}
}

export function pdfModes(select:HTMLSelectElement,available:Methods){
    const native=available.current?.native;
    for(const key of ['pdf','ocr','auto','local'] as const){
        const choice=new Option(t(`convert.${key}`),key);
        choice.disabled=key==='pdf'&&!native;
        select.add(choice);
    }
    select.value=native?'pdf':'ocr';
}
export function guidance(mode:string,available?:Methods){
    if(!available)return t('convert.imageCost');
    if(mode==='local')return t('convert.privacyLocal');
    if(!available.current&&available.known)return t('convert.noService');
    const hint=mode==='pdf'?t('convert.privacyPdf'):mode==='auto'?t('convert.balanced'):t('convert.privacy');
    const fallback=mode==='ocr'&&available.current&&!available.current.native?t('convert.fallback'):'';
    return [fallback,hint,available.current?.label].filter(Boolean).join(' ');
}
