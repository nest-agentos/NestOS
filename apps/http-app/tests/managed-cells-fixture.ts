import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {close, listen} from './tls-fixture';

export async function managedCellsFixture(principalId = 'shared') {
    const requests: Array<{path: string; project?: string; readonly?: string}> = [], created = new Set<string>();
    const authorization = {principalId, anonymous: false, revision: 'a'.repeat(64)};
    const active = new Map<string, string>(), interrupted: string[] = [];
    const server = createServer((request, response) => {
        void reply(request, response, requests, created, authorization, active, interrupted)
            .catch(() => json(response, {code: 'EIO'}, 500));
    });
    return {endpoint: 'http://127.0.0.1:' + await listen(server), requests, active, interrupted, close: () => close(server)};
}

type Authorization = {principalId: string; anonymous: boolean; revision: string};
const harness = {epoch:'managed-test', profiles:['codex', 'claude'].map(id=>({id, kind:id, projectRuntime:true, workspaces:[],
    capabilities:{create:true, resume:true, history:true, interrupt:true, interactions:false}}))};

async function reply(request: IncomingMessage, response: ServerResponse, requests: Awaited<ReturnType<typeof managedCellsFixture>>['requests'],
    created: Set<string>, authorization: Authorization, active: Map<string, string>, interrupted: string[]) {
    const node = {version:1, serverId:'managed-node', fileProtocol:'fs-agent-http-v1', api:{version:1}, httpEndpoint:'/',
        harness:true, projects:true, authorization};
    const url = new URL(request.url!, 'http://localhost'), path = url.pathname, project = request.headers['x-fsagent-project'] as string | undefined;
    const readonly = request.headers['x-fsagent-project-readonly'] as string | undefined;
    requests.push({path, project, readonly});
    if (request.headers.authorization !== 'Bearer SHARED_CELLS_TOKEN') return json(response, {code: 'EACCES'}, 403);
    if (path === '/v1/capabilities') return json(response, {node});
    if (path === '/v1/api/projects/roots') return json(response, {ok:true,value:{roots:[],execution:true,backend:'bubblewrap'}});
    if (path === '/v1/api/harness/profiles') return json(response, {ok:true,value:harness});
    if (path === '/v1/api/harness/sessions') {
        const input = JSON.parse(await body(request)), turn = active.get(input.profileId);
        const sessions = turn ? [{id:'native-1',title:'Running',cwd:'/projects/alice-native',status:'active',
            updatedAt:null,resumable:true,activeTurnId:turn}] : [];
        return json(response, {ok:true,value:{sessions,nextCursor:null}});
    }
    if (path === '/v1/api/harness/interrupt') {
        const input = JSON.parse(await body(request));
        if (active.get(input.profileId) !== input.turnId) return json(response, {ok:false,error:{code:'ENOENT',outcome:'not-committed'}});
        active.delete(input.profileId);
        interrupted.push(input.profileId);
        return json(response, {ok:true,value:{requestId:input.requestId,epoch:'managed-test',outcome:'committed',result:{}}});
    }
    if (path === '/v1/api/harness/create') {
        const input = JSON.parse(await body(request));
        if (input.profileId !== 'codex' || input.projectId !== 'alice-native' || input.workspaceId !== 'alice-native')
            return json(response, {ok:false,error:{code:'EACCES',outcome:'not-committed'}});
        return json(response,{ok:true,value:{requestId:input.requestId,epoch:'managed-test',outcome:'committed',
            result:{session:{id:'native-1',title:'New managed session',cwd:'/projects/alice-native',status:'idle',updatedAt:null,resumable:true}}}});
    }

    if (path === '/v1/api/projects/list') return json(response, {ok: true, value: {projects: ['alice-native', 'bob-native'].map(id => projectRecord(id, authorization))}});
    if (path === '/v1/api/projects/register') {
        const input = JSON.parse(await body(request));
        if (input.alias !== 'docs' || input.path !== 'alice-native') return json(response, {ok: false, error: {code: 'EINVAL'}});
        return json(response, {ok: true, value: {node, project: projectRecord(input.path, authorization)}});
    }
    if (path === '/v1/api/projects/read') {
        const {projectId} = JSON.parse(await body(request));
        if (!['alice-native', 'bob-native'].includes(projectId)) return json(response, {ok: false, error: {code: 'ENOENT'}});
        return json(response, {ok: true, value: {node, project: projectRecord(projectId, authorization), harness}});
    }
    if (!project || request.headers['x-fsagent-project-revision'] !== '1') return json(response, {code: 'EACCES'}, 403);
    if (path === '/v1/exports') return json(response, {version: 1, exports: [{alias: 'docs', access: 'rw', strongRevision: true, nameSemantics: 'source'}]});
    if (path.endsWith('/stat')) {
        const {paths} = JSON.parse(await body(request)) as {paths: string[]};
        return json(response, {results: paths.map(value => ({stat: stat(value, project, created)}))});
    }
    if (path.endsWith('/mutate')) {
        const input = JSON.parse(await body(request)) as {path: string};
        if (readonly !== 'false' || !inside(input.path, project)) return json(response, {outcome: 'not-committed', code: 'EACCES'}, 403);
        created.add(input.path.replace(/^\//, '')); return json(response, {outcome: 'committed'});
    }
    if (path.endsWith('/content') && inside(url.searchParams.get('path') ?? '', project)) return response.end(project + ' payload');
    return json(response, {code: 'ENOENT'}, 404);
}

function projectRecord(id: string, authorization: Authorization) {
    return {id, owner: id === 'alice-native' ? authorization.principalId : 'other-principal', name: id, alias: 'docs', path: id, access: 'rw', revision: 1, mounts: [], authorization,
        capabilities: {fileRead: true, fileWrite: true, run: true, sessionRead: true, sessionControl: true}};
}
function inside(value: string, project: string) {
    const normalized = value.replace(/^\//, '');
    return normalized === project || normalized.startsWith(project + '/');
}
function stat(value: string, project: string, created: Set<string>) {
    const normalized = value.replace(/^\//, '');
    if (!normalized || normalized === project || created.has(normalized)) return {kind: 'directory'};
    if (normalized === project + '/note.txt') return {kind: 'file'};
    return null;
}
function json(response: ServerResponse, data: unknown, status = 200) {
    response.writeHead(status, {'Content-Type': 'application/json'}); response.end(JSON.stringify(data));
}
async function body(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
}
