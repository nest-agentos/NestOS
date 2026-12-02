// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {RpcPeer} from '@nestos/app-transport/application';
import {connectApplication} from '../src/client/application-connection';
import {installHttpStatus} from '../src/client/status-banner';
import {t} from '@nestos/common';

const releases: Array<() => unknown> = [];
afterEach(async () => {
    for (const release of releases.splice(0).reverse()) await release();
    document.body.replaceChildren(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function connection(resumable = false) {
    vi.spyOn(console, 'error').mockImplementation(() => {}); history.replaceState({}, '', '/#/start');
    const server = new RpcPeer('server', async () => ({})); releases.push(() => server.close());
    const bootstrap = await server.bootstrap({backend: {reportClientDiagnostic: async () => {}}, services: {projects: {}}, commands: {execute: async () => {}, list: () => []}});
    let controller!: ReadableStreamDefaultController<Uint8Array>, expired = false;
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (String(_url) === '/api/identity') return Response.json({userId: 'admin'});
        if (new URL(String(_url), location.origin).pathname.startsWith('/api/v1/bus/pages/')) {
            const read = new URL(String(_url), location.origin).searchParams.get('read');
            return Response.json({request: JSON.parse(read!)});
        }
        if (!init?.method) return new Response(new ReadableStream<Uint8Array>({start(value) {controller = value;}}),
            {headers: resumable ? {'X-NestOS-View-Resume': '1'} : undefined});
        if (expired) return Response.json({error: {message: 'Expired'}}, {status: 400, headers: {'X-NestOS-View-Expired': '1'}});
        return Response.json(bootstrap);
    });
    vi.stubGlobal('fetch', fetcher);
    const client = connectApplication(); releases.push(() => client.close()); const root = await client.ready;
    return {client, root: (root as unknown as {commands: {execute(name: string): Promise<void>}}).commands,
        corrupt: () => controller.enqueue(new TextEncoder().encode('data: invalid\n\n')), expire: () => {expired = true;},
        disconnect: () => controller.close(),
        resumes: () => fetcher.mock.calls.filter(([url]) => String(url).includes('&after='))};
}

it.each([
    {slug: 'kanban', resource: '/board/tasks/manager'},
    {slug: 'workbench', resource: '/folder:x1/@harness/codex/native-session'},
])('boots $slug before SSE and pins later requests to the authenticated bootstrap identity', async ({slug, resource}) => {
    history.replaceState({}, '', '/#/' + slug + '/' + encodeURIComponent(resource));
    const host=new RpcPeer('server',async()=>({}));releases.push(()=>host.close());
    const bootstrap=await host.bootstrap({backend:{},services:{projects:{}}});
    const fetcher=vi.fn(async(input:unknown,_init?:RequestInit)=>{
        if (new URL(String(input), location.origin).pathname.startsWith('/api/v1/bus/pages/')) {
            const read = JSON.parse(new URL(String(input), location.origin).searchParams.get('read')!);
            return Response.json({request: read}, {headers: {'X-NestOS-Authenticated-User':'admin'}});
        }
        if(String(input).includes('/events?'))return new Response(new ReadableStream<Uint8Array>(),{headers:{'X-NestOS-View-Resume':'1'}});
        return Response.json(bootstrap,{headers:{'X-NestOS-Authenticated-User':'admin'}});
    });
    vi.stubGlobal('fetch',fetcher);
    const client=connectApplication();releases.push(()=>client.close());
    const ready = await client.ready;
    expect(fetcher).toHaveBeenCalledTimes(slug === 'kanban' ? 2 : 1);
    const [route,init]=fetcher.mock.calls.find(([url]) => url === '/api/application')!;
    expect(route).toBe('/api/application');
    const packet = JSON.parse(String(init?.body));
    if (slug === 'kanban') {
        expect(packet.initialRead).toBeUndefined();
        expect(ready.initialRead?.request.task).toEqual({boardId: 'tasks', itemId: 'manager'});
    }
    else expect(packet.initialView).toMatchObject({resourceId: resource, documents: ['theme', 'locale', 'session-browser:v1:admin.ui', 'session-browser:v1:admin.workbench'],
        workbench: {initialNavigation: false}});
    expect(new Headers(init?.headers).get('X-NestOS-User')).toBe(slug === 'kanban' ? 'admin' : null);
    await client.startDeferredEvents!();
    if (slug === 'kanban') {
        expect(fetcher).toHaveBeenCalledTimes(2);
        client.prepareWorkspaceEvents('workbench');
    }
    await vi.waitFor(() => expect(fetcher.mock.calls.at(-1)?.[0]).toMatch(/\/events\?.*&after=0/));
    expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get('X-NestOS-User')).toBe('admin');
});

it('replays a fatal update error that occurred before the status UI mounted and preserves an unsent draft', async () => {
    const f = await connection(), states: string[] = [];
    const stop = f.client.subscribeStatus(state => states.push(state)); f.corrupt();
    await vi.waitFor(() => expect(states.at(-1)).toBe('view-error')); stop();
    const draft = document.createElement('textarea'); draft.value = 'Unsent draft'; document.body.append(draft);
    const fetcher = vi.fn(), reload = vi.fn(); releases.push(installHttpStatus({connection: f.client, fetcher, reload}));
    expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.viewError'));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(false);
    expect(fetcher).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled(); expect(draft.value).toBe('Unsent draft');
});

it('replays expiration to a late UI subscriber and checks readiness without repeating the failed operation', async () => {
    const f = await connection(); f.expire();
    await expect(f.root.execute('write')).rejects.toMatchObject({code: 'ECAPABILITY', viewReason: 'VIEW_EXPIRED',
        message: t('httpApp.viewRecovering')});
    const fetcher = vi.fn(async () => Response.json({ready: true})), reload = vi.fn();
    releases.push(installHttpStatus({connection: f.client, fetcher, reload}));
    await vi.waitFor(() => expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.viewExpiredReady')));
    expect(fetcher).toHaveBeenCalledOnce(); expect(reload).not.toHaveBeenCalled();
});

it('parks an interrupted stream while hidden and resumes from its cursor when visible', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const f = await connection(true), states: string[] = [];
    releases.push(f.client.subscribeStatus(state => states.push(state)));
    hidden = true; f.disconnect();
    await vi.waitFor(() => expect(states.at(-1)).toBe('reconnecting'));
    window.dispatchEvent(new Event('online'));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.resumes()).toHaveLength(0);
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(f.resumes()).toHaveLength(1));
    expect(f.resumes()[0][0]).toContain('&after=0');
});

it('pins the authenticated user and refuses to rebuild an old page for a different certificate user', async () => {
    const f = await connection();
    const fetcher = vi.fn(async () => Response.json({userId: 'alice'})); vi.stubGlobal('fetch', fetcher);
    const other = connectApplication(); releases.push(() => other.close());
    await expect(other.ready).rejects.toThrow('Certificate user changed');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await f.client.close();
});
