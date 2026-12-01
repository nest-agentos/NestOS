// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {VFSUIShell} from '@nestos/vfs-ui';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {WORKSPACES} from '../../../apps/web-app/src/config/modules';
import {entertainmentGames} from '../src/entertainment/games';

it('places Entertainment between Digital Twin and Toolbox and supports game and file navigation in the VFS sidebar',async()=>{
    const modules=WORKSPACES.map(workspace=>workspace.slug);
    const index=modules.indexOf('entertainment');
    expect(modules.slice(index-1,index+2)).toEqual(['twin','entertainment','toolbox']);
    expect(WORKSPACES[index].type).toBe('standard');

    const navigate=vi.fn(async()=>{}),activate=vi.fn();
    const {navigationLinks,virtualViews}=entertainmentGames({} as ApplicationBackend,'entertainment',navigate);
    const file={id:'/fixture.md',parentId:null,label:'fixture.md',kind:'file' as const,modifiedAt:1};
    const container=document.createElement('div');
    const browser=new VFSUIShell({
        sessionListContainer:container,title:'Entertainment',source:{get:async()=>file,children:async parent=>parent===null?[file]:[],subscribe:()=>()=>{}},
        appearance:{showTimestamp:false},autoSelectFirst:false,navigationLinks,
    });
    try{
        browser.on('sessionSelected',({item})=>activate(item));
        await browser.start();
        const game=container.querySelector<HTMLElement>('[href="#/entertainment/games/xiangqi"]');
        expect(game).not.toBeNull();
        game!.click();
        await vi.waitFor(()=>expect(navigate).toHaveBeenCalledWith(virtualViews[0].id));
        const entry=container.querySelector<HTMLElement>('[data-item-id="/fixture.md"]');
        expect(entry).not.toBeNull();
        entry!.click();
        await vi.waitFor(()=>expect(activate).toHaveBeenCalledWith(expect.objectContaining({id:file.id})));
    }finally{browser.destroy();}
});
