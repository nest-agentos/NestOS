import {randomUUID,t} from '@nestos/common';
import {openRaster,type Box} from '@nestos/ocr';
import type {Assets} from './save';
import type {Sheet} from './draft';
import {Proofreader} from '../proofreader';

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
    private mono=false;
    useImage(image:(page:number)=>Promise<Blob>){this.image=image;}
    private filter(){
        const label=document.createElement('label'),toggle=document.createElement('input');
        toggle.type='checkbox';toggle.checked=this.mono;
        toggle.onchange=()=>this.mono=toggle.checked;
        label.append(toggle,t('convert.color'));
        return label;
    }
    private clear(){if(this.url)URL.revokeObjectURL(this.url);}
    async show(sheet:Sheet,crop:(task:()=>Promise<File>)=>void){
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
        frame.className='book-image';box.hidden=true;
        img.alt=sheet.name;img.src=this.url=URL.createObjectURL(blob);img.draggable=false;
        frame.append(img,box);
        this.panel.append(t('convert.cards.inspect'),document.createElement('br'),this.filter(),frame);
        drag(img,box,area=>crop(async()=>{
            const raster=await openRaster(blob,this.signal);
            try{return await raster.crop(area,randomUUID()+'.png',this.mono);}finally{raster.close();}
        }));
    }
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
