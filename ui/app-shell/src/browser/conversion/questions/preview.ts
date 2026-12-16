import {randomUUID,t} from '@nestos/common';
import {openRaster,type Box} from '@nestos/ocr';
import type {StudyField} from '@nestos/mdxeditor';
import type {Assets} from './save';
import type {Sheet} from './draft';
import {PreviewMode} from '../preview-mode';
import {Proofreader} from '../proofreader';

const CROP_TARGETS:readonly StudyField[]=['question','answer','explanation'];

export class Originals {
    private url?:string;
    private version=0;
    private proof:Proofreader;
    readonly panel=document.createElement('section');
    constructor(private signal:AbortSignal,asset:Assets,private image?:(page:number)=>Promise<Blob>){
        this.proof=new Proofreader(signal,randomUUID(),asset,()=>{});
        this.proof.locked=true;
        signal.addEventListener('abort',()=>this.clear(),{once:true});
    }
    private outputFilter=false;
    private filtered=false;
    get monochrome(){return this.outputFilter;}
    set monochrome(value:boolean){this.outputFilter=this.filtered=value;}
    useImage(image:(page:number)=>Promise<Blob>){this.image=image;}
    private clear(){if(this.url)URL.revokeObjectURL(this.url);this.url=undefined;}
    async show(sheet:Sheet,crop:(field:StudyField,task:()=>Promise<File>)=>void){
        this.clear();
        const version=++this.version;
        this.panel.replaceChildren();
        if(!this.image){
            this.panel.append(this.proof.panel);
            this.proof.show(new Map([[sheet.page,sheet.content]]));this.proof.select(sheet.page);
            return;
        }
        const blob=await this.image(sheet.page);
        if(this.signal.aborted||version!==this.version)return;
        const img=document.createElement('img'),box=document.createElement('div'),frame=document.createElement('div');
        const picker=document.createElement('div');
        picker.className='book-crop-picker';picker.hidden=true;
        frame.className='book-image';box.hidden=true;
        img.alt=sheet.name;img.draggable=false;
        const mode=this.imageMode(blob,img,version);
        frame.append(img,box);
        const hint=document.createElement('small');hint.textContent=t('convert.cards.inspect');
        this.panel.append(mode.panel,hint,picker,frame);
        drag(img,box,area=>showCropPicker(picker,box,field=>crop(field,async()=>{
            const raster=await openRaster(blob,this.signal);
            try{return await raster.crop(area,randomUUID()+'.png');}finally{raster.close();}
        })));
    }
    private imageMode(blob:Blob,img:HTMLImageElement,version:number){
        const error=document.createElement('small');
        error.setAttribute('role','status');
        let request=0;
        const mode=new PreviewMode(()=>void render());
        const render=async()=>{
            const current=++request;
            error.textContent='';
            this.filtered=mode.filtered;
            const active=()=>!this.signal.aborted&&version===this.version&&current===request;
            try{
                const preview=await mode.image(blob,this.signal);
                if(!active())return;
                this.clear();
                img.src=this.url=URL.createObjectURL(preview);
            }catch{
                if(!active())return;
                error.textContent=t('convert.error');
                mode.set(false);
                this.filtered=false;
                this.clear();
                img.src=this.url=URL.createObjectURL(blob);
            }
        };
        mode.panel.append(error);
        mode.set(this.filtered);
        void render();
        return mode;
    }
}
function showCropPicker(picker:HTMLElement,box:HTMLElement,choose:(field:StudyField)=>void){
    picker.replaceChildren();
    const label=document.createElement('span');label.textContent=t('convert.cards.cropTo');
    picker.append(label);
    for(const field of CROP_TARGETS){
        const b=document.createElement('button');b.type='button';b.textContent=t(`convert.cards.${field}`);
        b.onclick=()=>{picker.hidden=true;box.hidden=true;choose(field);};
        picker.append(b);
    }
    const cancel=document.createElement('button');cancel.type='button';cancel.textContent=t('convert.cancel');
    cancel.onclick=()=>{picker.hidden=true;box.hidden=true;};
    picker.append(cancel);
    picker.hidden=false;
}
function drag(img:HTMLImageElement,outline:HTMLElement,done:(area:Box)=>void){
    let start:number[]|undefined;
    const norm=(n:number)=>Math.round(Math.max(0,Math.min(1,n))*1000);
    const point=(e:PointerEvent)=>{
        const rect=img.getBoundingClientRect();
        return [norm((e.clientX-rect.left)/rect.width),norm((e.clientY-rect.top)/rect.height)] as const;
    };
    img.onpointerdown=e=>{start=[...point(e)];img.setPointerCapture(e.pointerId);};
    img.onpointercancel=()=>{start=undefined;outline.hidden=true;};
    img.onpointermove=img.onpointerup=e=>{
        if(!start)return;
        const [x,y]=point(e),a=start[0]!,b=start[1]!;
        const left=Math.min(x,a),top=Math.min(y,b),w=Math.abs(x-a),h=Math.abs(y-b);
        outline.hidden=false;
        outline.style.cssText='left:'+left/10+'%;top:'+top/10+'%;width:'+w/10+'%;height:'+h/10+'%';
        if(e.type!=='pointerup')return;
        start=undefined;
        if(w>5&&h>5)done([left,top,left+w,top+h]);
    };
}
