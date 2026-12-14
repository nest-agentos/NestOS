import {t} from '@nestos/common';

export function conversionHeading(title:string,path:string,target:HTMLInputElement) {
    const header=document.createElement('header'),heading=document.createElement('h2');
    const source=document.createElement('span'),arrow=document.createElement('span');
    header.className='document-conversion__heading';
    heading.textContent=title;
    source.textContent=path.split('/').pop()||path;
    source.title=path;
    arrow.textContent='→';
    arrow.setAttribute('aria-hidden','true');
    target.setAttribute('aria-label',t('convert.target'));
    target.placeholder=t('convert.target');
    target.disabled=true;
    header.append(heading,source,arrow,target);
    return header;
}
