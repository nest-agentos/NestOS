import {expect,it,vi} from 'vitest';
import {readStartup} from '../src/host/startup-read';
function fixture() {
 const eventBaseline=vi.fn(async()=>({streamId:'events',sequence:1})),readUiDocuments=vi.fn(async()=>({theme:'dark'})),decisionSnapshot=vi.fn(async()=>({observedAt:2}));
 return {backend:{events:{eventBaseline},readUiDocuments} as never,services:{kanban:{decisionSnapshot}} as never,eventBaseline,readUiDocuments,decisionSnapshot};
}
it('captures the event watermark first and starts only requested independent sources concurrently',async()=>{
 const f=fixture();let finish!:(value:Record<string,unknown>)=>void;
 f.readUiDocuments.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 const pending=readStartup(f.backend,f.services,{eventBaseline:true,documents:['theme'],decision:{boardId:'b',query:{sections:['page']}}});
 await vi.waitFor(()=>expect(f.decisionSnapshot).toHaveBeenCalledOnce());expect(f.eventBaseline).toHaveBeenCalledOnce();
 expect(f.eventBaseline.mock.invocationCallOrder[0]).toBeLessThan(f.decisionSnapshot.mock.invocationCallOrder[0]);finish({theme:'dark'});
 expect(await pending).toMatchObject({eventBaseline:{value:{sequence:1}},documents:{value:{theme:'dark'}},decision:{value:{observedAt:2}}});
 const other=fixture();await readStartup(other.backend,other.services,{documents:['theme']});expect(other.eventBaseline).not.toHaveBeenCalled();expect(other.decisionSnapshot).not.toHaveBeenCalled();
});
it('preserves a denied section without hiding independent results or leaking private errors',async()=>{
 const f=fixture(),warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  f.decisionSnapshot.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_BODY'),{code:'FORBIDDEN'}));
  const result=await readStartup(f.backend,f.services,{documents:['theme'],decision:{boardId:'b',query:{}}});
  expect(result.decision).toEqual({code:'FORBIDDEN'});expect(result.documents).toEqual({value:{theme:'dark'}});
  expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE_BODY');expect(warn).toHaveBeenCalledWith('[ApplicationRead]',expect.objectContaining({operationId:expect.any(String),stage:'decision',result:'failure',code:'FORBIDDEN',durationMs:expect.any(Number)}));
 }finally{warn.mockRestore();}
});

it('returns the requested navigation permission without opening the management workspace', async () => {
 const f = fixture();
 const capabilities = vi.fn(async () => ({canView: false})), overview = vi.fn();
 const backend = {...f.backend as object, superadmin: {capabilities, overview}} as Parameters<typeof readStartup>[0];
 expect(await readStartup(backend, f.services, {documents: ['theme']})).not.toHaveProperty('superadminNavigation');
 expect(capabilities).not.toHaveBeenCalled();
 const result = await readStartup(backend, f.services, {documents: ['theme'], superadminNavigation: true});
 expect(result).toMatchObject({documents: {value: {theme: 'dark'}}, superadminNavigation: {value: false}});
 expect(capabilities).toHaveBeenCalledOnce();
 expect(overview).not.toHaveBeenCalled();
});

it('reads one authorized twin page after its event cursor and isolates section failures', async () => {
    const f = fixture(), readView = vi.fn(async () => ({workspace: {id: 'personal'}}));
    const services = {digitalTwin: {readView}} as never;
    const request = {eventBaseline: true, twin: {page: 'runs' as const, runId: 'run-1'}};
    const result = await readStartup(f.backend, services, request);
    expect(f.eventBaseline.mock.invocationCallOrder[0]).toBeLessThan(readView.mock.invocationCallOrder[0]);
    expect(readView).toHaveBeenCalledExactlyOnceWith({...request.twin, includeWorkspaces: true});
    expect(result.twin?.value?.workspace.id).toBe('personal');
    readView.mockRejectedValueOnce(Object.assign(new Error(), {code: 'EACCES'}));
    expect((await readStartup(f.backend, services, request)).twin).toEqual({code: 'EACCES'});
    await readStartup(f.backend, services, {eventBaseline: true});
    f.eventBaseline.mockRejectedValueOnce(new Error());
    expect((await readStartup(f.backend, services, request)).twin).toBeUndefined();
    expect(readView).toHaveBeenCalledTimes(2);
});

it('rejects invalid workspace, scanner or pagination selectors before reading twin data', async () => {
    const f = fixture(), readView = vi.fn();
    for (const twin of [{page: 'sources'}, {page: 'profile', workspace: 'another'}, {page: 'overview', offset: 5},
        {page: 'memories', runId: 'run-1'}, {page: 'runs', runId: 'x'.repeat(257)}]) {
        await expect(readStartup(f.backend, {digitalTwin: {readView}} as never, {eventBaseline: true, twin} as never))
            .rejects.toMatchObject({code: 'EINVAL'});
    }
    expect(readView).not.toHaveBeenCalled();
});

it('shares the baseline count and only reads assistant details on demand', async () => {
    const f = fixture(), notificationSummary = vi.fn(async () => ({unread: 7, head: {streamId: 'e', sequence: 2}}));
    const assistantOverview = vi.fn(async () => ({events: [], unavailable: [], scanners: []}));
    const listNotifications = vi.fn(async () => ({items: []}));
    const backend = {events: {notificationSummary, listNotifications}, assistantOverview, readUiDocuments: f.readUiDocuments} as never;
    const result = await readStartup(backend, f.services, {eventBaseline: true, modules: {assistant: 'required', templates: 'required', flows: 'required'}});
    expect(result.modules).toEqual({assistant: {value: {level: 'required', data: {unread: 7}}},
        templates: {value: {level: 'required', data: {}}}, flows: {value: {level: 'required', data: {}}}});
    expect(notificationSummary).toHaveBeenCalledOnce();
    for (const read of [assistantOverview, listNotifications, f.readUiDocuments]) expect(read).not.toHaveBeenCalled();
    const full = await readStartup(backend, f.services, {modules: {assistant: 'full'}});
    expect(full.modules?.assistant?.value).toMatchObject({level: 'full', data: {unread: 7, overview: {events: []}, notifications: {items: []}}});
    expect(f.readUiDocuments).toHaveBeenCalledWith(['nestos_assistant_menu_v1']);
    expect(full.modules?.flows).toBeUndefined();
});

it('rejects unsupported module names and levels before any reads', async () => {
    const f = fixture();
    for (const modules of [null, [], {assistant: 'write'}, {constructor: 'full'}, {unknown: 'required'}])
        await expect(readStartup(f.backend, f.services, {documents: ['theme'], modules} as never)).rejects.toMatchObject({code: 'EINVAL'});
    expect(f.readUiDocuments).not.toHaveBeenCalled();
});

it('prepares the first visible decision page even when there are multiple boards', async () => {
    const f = fixture();
    const catalog = vi.fn(async () => [{id: 'first'}, {id: 'next'}]);
    const result = await readStartup(f.backend, {kanban: {catalog, decisionSnapshot: f.decisionSnapshot}} as never, {kanbanCatalog: {autoOpenLocale: 'zh'}});
    expect(result.landingDecision?.boardId).toBe('first');
    expect(f.decisionSnapshot).toHaveBeenCalledOnce();
    await readStartup(f.backend, {kanban: {catalog, decisionSnapshot: f.decisionSnapshot}} as never, {kanbanCatalog: true});
    expect(f.decisionSnapshot).toHaveBeenCalledOnce();
});
