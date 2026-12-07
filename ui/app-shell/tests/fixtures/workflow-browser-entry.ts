import {setLocale} from '@nestos/common';
import {createNestosAppBusClient,overlayAppBusBackend} from '@nestos/app-transport/http';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {RoomChainPage} from '../../src/rooms/chain-page';

setLocale('zh-CN');
const params=new URLSearchParams(location.search),bus=createNestosAppBusClient({fetcher:window.fetch.bind(window)});
const backend=overlayAppBusBackend({} as ApplicationBackend,bus);
const page=new RoomChainPage({projectId:params.get('project')!,chainId:params.get('run')!,branchId:params.get('branch')!,
    backend:{roomChains:backend.roomChains!,changeRoomChain:backend.changeRoomChain!,readRoom:backend.readRoom!,listRooms:backend.listRooms!,
        roomTargets:backend.roomTargets!,roomWorkflows:backend.roomWorkflows},title(title){document.title=title;},
    async open(run,branch){params.set('run',run!);params.set('branch',branch!);location.search=params.toString();}});
void page.mount(document.body);
