import {setLocale} from '@nestos/common';
import {createNestosAppBusClient,overlayAppBusBackend} from '@nestos/app-transport/http';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {RoomChainPage} from '../../src/rooms/chain-page';
import {RoomPage,type PageOptions} from '../../src/rooms/page';

setLocale('zh-CN');
const params=new URLSearchParams(location.search),bus=createNestosAppBusClient({fetcher:window.fetch.bind(window)});
const backend=overlayAppBusBackend({} as ApplicationBackend,bus);
const projectId=params.get('project')!;
async function openRoom(roomId:string) {
    params.delete('run');params.delete('branch');params.set('discussion',roomId);
    location.search=params.toString();
}
async function openRun(run?:string,branch?:string) {
    params.delete('discussion');params.set('run',run ?? '');
    params.set('branch',branch ?? '');location.search=params.toString();
}
const options:PageOptions={projectId,backend:backend as PageOptions['backend'],workflow:backend.roomWorkflows,
    navigation:{openRoom,openRun,openAdvanced:()=>openRun()},open:openRoom,async openNative(){},changed(){}};
const discussion=params.get('discussion');
const page=discussion?new RoomPage({...options,roomId:discussion==='new'?undefined:discussion}):
    new RoomChainPage({projectId,chainId:params.get('run')!,branchId:params.get('branch')!,
    backend:{roomChains:backend.roomChains!,changeRoomChain:backend.changeRoomChain!,readRoom:backend.readRoom!,listRooms:backend.listRooms!,
        roomTargets:backend.roomTargets!,roomWorkflows:backend.roomWorkflows},title(title){document.title=title;},
    renderRoom:(roomId,readOnly)=>new RoomPage({...options,roomId,readOnly}),openRoom,open:openRun});
void page.mount(document.body);
