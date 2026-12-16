import {t} from '@nestos/common';
import {filterImage} from './color-filter';

export class PreviewMode {
    readonly panel=document.createElement('div');
    private buttons:HTMLButtonElement[]=[];
    filtered=false;
    constructor(change:()=>void){
        this.panel.className='conversion-preview-mode';
        this.panel.setAttribute('role','group');
        this.panel.setAttribute('aria-label',t('convert.original'));
        for(const filtered of [false,true]){
            const button=document.createElement('button');
            button.type='button';
            button.textContent=t(filtered?'convert.filteredImage':'convert.originalImage');
            button.onclick=()=>{
                if(this.filtered===filtered)return;
                this.set(filtered);
                change();
            };
            this.buttons.push(button);
            this.panel.append(button);
        }
        this.set(false);
    }
    set(filtered:boolean){
        this.filtered=filtered;
        this.buttons.forEach((button,i)=>button.setAttribute('aria-pressed',String(filtered===(i===1))));
    }
    async image(blob:Blob,signal:AbortSignal){
        return this.filtered?filterImage(blob,signal,true):blob;
    }
}
