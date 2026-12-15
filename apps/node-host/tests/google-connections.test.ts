import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, it, vi} from 'vitest';
import {NodeToolConnections} from '../src/runtime/tool-connections';
import {loadNodeToolModules} from '../src/runtime/tool-modules';

// Keep provider HTTP inside the test fetch stub. Worker isolation has its own suite.
vi.mock('../src/runtime/tool-worker/tool', () => ({processTool: (tool:unknown) => tool}));

it('binds shared Google tool code to each user’s private connection and workspace', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'google-users-'));
    const module = fileURLToPath(new URL('../../../tools/googlecli/node/extension.mjs', import.meta.url));
    const logs: string[] = [];
    const fetcher = vi.fn(async (url: string | URL, init: RequestInit) => {
        if (String(url).includes('oauth2')) return Response.json({access_token: new URLSearchParams(init.body as URLSearchParams).get('refresh_token')});
        const authorization = (init.headers as Record<string, string>).Authorization;
        const owner = authorization === 'Bearer alice-token' ? 'alice' : authorization === 'Bearer bob-token' ? 'bob' : 'invalid';
        expect(owner).not.toBe('invalid');
        if (new URL(url).pathname.endsWith('/profile')) return Response.json({historyId:'1',emailAddress:owner+'@example.org'});
        if (new URL(url).pathname.endsWith('/messages')) return Response.json({messages: [{id: 'same-message-id'}]});
        return Response.json({id: 'same-message-id', threadId:'test',internalDate:'123',historyId:'1',payload: {mimeType: 'text/plain', body: {data: Buffer.from(owner + ' private message').toString('base64url')}}});
    });
    vi.stubGlobal('fetch', fetcher);
    const users = ['alice', 'bob'].map(name => ({name, connections: new NodeToolConnections(path.join(root, name), {fetcher: fetch}), files: new Map<string, string>()}));
    try {
        for (const user of users) {
            const tools = await loadNodeToolModules(JSON.stringify([module]), user.connections);
            await user.connections.save({id: 'personal', type: 'google-workspace', name: 'Personal', values: {
                clientId: 'client', clientSecret: user.name + '-secret', refreshToken: user.name + '-token'}});
            const tool = tools.find(tool => tool.name === 'google.collect')!;
            await tool.call(tool.inputSchema.parse({resource: 'mail', connection: 'personal', directory: 'imports/mail'}), {
                cwd:'/workspace/personal/mail/default', operationId: 'collect-' + user.name, onProgress: async (value: {message: string}) => {logs.push(value.message);},
                vfs: {readFile: async (file: string) => {
                    if (!user.files.has(file)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
                    return user.files.get(file)!;
                }, writeFile: async (file: string, content: string) => {user.files.set(file, content);}, listFiles: async () => []},
            } as never);
        }
        expect([...users[0].files.values()].join('')).toContain('alice private message');
        expect([...users[0].files.keys()].some(file => file.startsWith('/workspace/personal/mail/default/') && file.endsWith('.email'))).toBe(true);
        expect([...users[0].files.values()].join('')).not.toContain('bob private message');
        expect([...users[1].files.values()].join('')).toContain('bob private message');
        expect([...users[1].files.values()].join('')).not.toContain('alice private message');
        expect(JSON.stringify(await users[0].connections.snapshot())).not.toContain('alice-token');
        expect(logs.join('')).not.toMatch(/private message|-token|-secret/);
        await users[0].connections.remove('personal');
        await expect(users[0].connections.resolve('personal', 'google-workspace')).rejects.toThrow('TOOL_CONNECTION_NOT_FOUND');
        expect((await users[1].connections.resolve('personal', 'google-workspace')).refreshToken).toBe('bob-token');
    } finally {await Promise.all(users.map(user => user.connections.close())); vi.unstubAllGlobals(); await rm(root, {recursive: true, force: true});}
});

it('keeps Gmail profiles in their own user store even with the same connection ID', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gmail-owners-'));
    const module = fileURLToPath(new URL('../../../tools/mail-tools/node/extension.mjs', import.meta.url));
    const fetcher = vi.fn(async (url: string | URL, init: RequestInit) => {
        if (String(url).includes('oauth2')) return Response.json({access_token:new URLSearchParams(String(init.body)).get('refresh_token')});
        expect(String(url)).toBe('https://gmail.googleapis.com/gmail/v1/users/me/profile');
        const authorization = new Headers(init.headers).get('Authorization');
        expect(authorization).toMatch(/^Bearer (alice|bob)-token$/);
        return Response.json({messagesTotal:authorization === 'Bearer alice-token' ? 5 : 7, threadsTotal:1,emailAddress:'private'});
    });
    vi.stubGlobal('fetch', fetcher);
    const users = ['alice','bob'].map(name => ({name, connections:new NodeToolConnections(path.join(root,name),{fetcher:fetch})}));
    try {
        for (const {name,connections} of users) {
            const tools = await loadNodeToolModules(JSON.stringify([module]),connections);
            await connections.save({id:'personal',type:'google-mail',name:'Gmail',values:{
                clientId:'client',clientSecret:'secret',refreshToken:name+'-token'}});
            const profile = tools.find(t => t.name === 'gmail.profile')!;
            expect(() => profile.inputSchema.parse({connection:'personal',actor:'someone'})).toThrow();
            const result = await profile.call(profile.inputSchema.parse({connection:'personal'}),{} as never);
            expect(result.data).toEqual({messagesTotal:name === 'alice' ? 5 : 7,threadsTotal:1});
            expect(JSON.stringify(await connections.snapshot())).not.toContain(name+'-token');
        }
    } finally {await Promise.all(users.map(u=>u.connections.close()));vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
});

it('exchanges Google OAuth codes with PKCE and requests only selected Gmail permissions', async () => {
    const root = await mkdtemp(path.join(tmpdir(),'gmail-pkce-'));
    const module = fileURLToPath(new URL('../../../tools/mail-tools/node/extension.mjs', import.meta.url));
    const scope = 'https://www.googleapis.com/auth/gmail.readonly';
    const fetcher = vi.fn(async (url:unknown, init?:RequestInit) => {
        expect(String(url)).toBe('https://oauth2.googleapis.com/token');
        expect((init?.body as URLSearchParams).get('code_verifier')).toBeTruthy();
        return Response.json({access_token:'access-value',refresh_token:'refresh-value',expires_in:3600,scope});
    });
    const store = new NodeToolConnections(root,{fetcher,redirectUri:'https://example.org/api/tool-connections/callback'});
    try {
        await loadNodeToolModules(JSON.stringify([module]),store);
        await store.save({id:'mine',type:'google-mail',name:'Gmail',values:{clientId:'client',clientSecret:'private-secret'}});
        const flow = await store.beginAuthorization('mine',['read'],'grant');
        const url = new URL(flow.url!);
        expect(url.origin).toBe('https://accounts.google.com');
        expect(url.searchParams.get('scope')).toBe(scope);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        await store.completeAuthorization({state:url.searchParams.get('state')!,code:'test-code'});
        expect(await store.accessToken('mine','google-mail')).toBe('access-value');
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(await store.snapshot())).not.toMatch(/access-value|refresh-value|private-secret|test-code/);
    } finally {await store.close();await rm(root,{recursive:true,force:true});}
});
