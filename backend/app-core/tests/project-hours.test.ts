import {it,expect,vi} from 'vitest';
import {readProjectHours} from '../src/projects/project-hours';

function fixture(){
    const close=vi.fn(),hourlyUsage=vi.fn(async()=>({rows:[],observedAt:1,incomplete:0,truncated:false,code:null}));
    const profiles=async()=>({profiles:['codex','agy'].map(id=>({id,projectRuntime:true,capabilities:{hourlyUsage:id==='codex'}}))});
    const list=vi.fn(()=>[{id:'a'}]);
    const projectHarness=vi.fn(async()=>({profiles,close,hourlyUsage}));
    return {host:{list,projectHarness} as never,list,projectHarness,close,hourlyUsage};
}
it('reads only supported profiles through the registered project and closes the client',async()=>{
    const f=fixture();
    const data=await readProjectHours(f.host,'x1',0,3600000);
    expect(f.projectHarness).toHaveBeenCalledWith('x1',expect.objectContaining({requireRegistered:true}));
    expect(f.hourlyUsage).toHaveBeenCalledOnce();
    expect(data[1]).toMatchObject({profileId:'agy',code:'ECAPABILITY'});
    expect(f.close).toHaveBeenCalledOnce();
});
it('discards results across a remount and rejects unbounded queries',async()=>{
    const f=fixture();
    await expect(readProjectHours(f.host,'x1',0,3600000*769)).rejects.toMatchObject({code:'EINVAL'});
    expect(f.projectHarness).not.toHaveBeenCalled();
    f.list.mockReturnValueOnce([{id:'other'}]);
    await expect(readProjectHours(f.host,'x1',0,3600000)).rejects.toMatchObject({code:'ECONFLICT'});
    expect(f.close).toHaveBeenCalledOnce();
});
