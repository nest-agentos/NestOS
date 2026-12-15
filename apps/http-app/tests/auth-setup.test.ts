import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createCertificates, initializeAuthRoot, loadCertificates, options, runHttpHost, startHost} from '@nestos/node-host/http';
import {acquireHostLock} from '@nestos/node-host/storage';
import {authMode, checkAuthMode, checkAuthRoot} from '../../node-host/src/http/auth-root';
import {runAuthSetup} from '../../node-host/src/http/auth-setup';
import {parseUniqueJSON} from '../../node-host/src/runtime/strict-json';
import {defaultModuleActions} from '../../node-host/src/storage/user-module-permissions';

let temp: string, root: string, usersDir: string, certDir: string, policyDir: string;
const write = (file: string, value: unknown) => writeFile(file, JSON.stringify(value), {mode: 0o600});
const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'));

beforeEach(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'nestos-auth-test-'));
    root = path.join(temp, 'root');
    usersDir = path.join(root, 'home');
    certDir = path.join(temp, 'certs');
    policyDir = path.join(root, '_meta', 'user-permissions');
});
afterEach(async () => {vi.unstubAllEnvs(); await rm(temp, {recursive:true, force:true});});

it('rejects missing, conflicting, invalid and production single-user authentication before any host work', async () => {
    await expect(startHost({} as never)).rejects.toMatchObject({code:'HTTP_AUTH_MODE_REQUIRED'});
    expect(() => authMode('single-user-dev', 'multi-user')).toThrow('CONFLICT');
    expect(() => authMode('multi')).toThrow('REQUIRED');
    expect(() => options(['--auth-mode=multi-user','--auth-mode','single-user-dev'])).toThrow('CONFLICT');
    const dev = {authMode:'single-user-dev' as const, host:'127.0.0.1'};
    expect(() => checkAuthMode({...dev,logMode:'release'})).toThrow('FORBIDDEN');
    expect(() => checkAuthMode({...dev,usersDir})).toThrow('LOCAL_ONLY');
    expect(() => checkAuthMode({...dev,host:'0.0.0.0'})).toThrow('LOCAL_ONLY');
    expect(() => checkAuthMode({...dev,authMode:'multi-user'})).toThrow('REQUIRED');
    await expect(startHost({...dev,root,usersDir,authMode:'multi-user'} as never)).rejects.toThrow();
    expect(await readdir(temp)).toEqual([]);
});

it('rejects a missing mount, copied marker, symbolic link, unsafe mode and development access to an enrolled root', async () => {
    await initializeAuthRoot({root,usersDir});
    await checkAuthRoot({root,usersDir});
    await expect(startHost({authMode:'single-user-dev',host:'127.0.0.1',root} as never)).rejects.toThrow('FORBIDDEN');
    const moved = path.join(temp, 'moved');
    await rename(usersDir, moved);
    await mkdir(usersDir, {mode:0o700});
    await expect(checkAuthRoot({root,usersDir})).rejects.toThrow('UNINITIALIZED');
    const marker = '.nestos-users-v1.json';
    await write(path.join(usersDir,marker), await read(path.join(moved,marker)));
    await expect(checkAuthRoot({root,usersDir})).rejects.toThrow('MISMATCH');
    const link = path.join(temp, 'link');
    await symlink(moved,link);
    await expect(checkAuthRoot({root,usersDir:link})).rejects.toThrow('INVALID');
    await checkAuthRoot({root,usersDir:moved});
    await chmod(moved,0o755);
    await expect(checkAuthRoot({root,usersDir:moved})).rejects.toThrow('UNSAFE');
});

it('handles escaped string delimiters, rejects escaped duplicate names and refuses oversized JSON nesting', () => {
    expect(parseUniqueJSON(JSON.stringify({'a{}': '"', seq:[{a:'\\"'},{a:1}]}))).toMatchObject({seq:[{}, {a:1}]});
    expect(() => parseUniqueJSON('{"a":1,"\\u0061":2}')).toThrow('Duplicate');
    expect(() => parseUniqueJSON('{"s":[{"x":3,"x":true}]}')).toThrow('Duplicate');
    expect(() => parseUniqueJSON('['.repeat(65)+']'.repeat(65))).toThrow('nesting');
});

it('supports explicit offline CLI initialization and preflight without listening', async () => {
    vi.stubEnv('INIT_CWD',temp);
    await createCertificates(certDir,['127.0.0.1']);
    const config = path.join(temp,'nestos.json');
    await write(config,{rootDir:'root',http:{authMode:'multi-user',usersDir:'root/home',certDir:'certs'}});
    await runHttpHost(['--auth-setup=init'], undefined, 'release');
    await runHttpHost(['--auth-setup=check'], undefined, 'release');
    await expect(runHttpHost(['--auth-mode=single-user-dev'], undefined,'release')).rejects.toThrow('CONFLICT');
    await expect(runHttpHost(['--init-certs','--auth-setup=init'])).rejects.toThrow('CONFLICT');
    await checkAuthRoot({root,usersDir});
});

async function legacy() {
    await createCertificates(certDir,['127.0.0.1']);
    await mkdir(policyDir,{recursive:true,mode:0o700}); await mkdir(usersDir,{mode:0o700});
    const clients = path.join(certDir,'clients.json'), mapping = path.join(temp,'mapping.json');
    const [fp] = Object.keys(await read(clients));
    await write(clients,[fp]);
    await write(mapping,{[fp]:{userId:'alice'}});
    const modules = path.join(policyDir,'user-modules.json'), grants = path.join(policyDir,'mcp-grants.json');
    const actions: Partial<ReturnType<typeof defaultModuleActions>> = defaultModuleActions('alice');
    delete actions['mcp.use'];
    await write(modules,{version:1,users:[{userId:'alice',active:true,revision:7,actions,allowedToolIds:[]}]});
    await write(grants,{version:1,grants:[{id:randomUUID()},{id:randomUUID(),revokedAt:1}]});
    return {input:{root,usersDir,certDir,mapping},clients,modules,grants,fp};
}

it('requires explicit exact mappings and refuses duplicate, missing, added and conflicting certificate owners', async () => {
    const {input,fp,clients} = await legacy();
    await expect(loadCertificates(certDir)).rejects.toMatchObject({code:'CLIENT_POLICY_INVALID'});
    await expect(runAuthSetup({...input,mapping:undefined},'plan')).rejects.toThrow('MAPPING_REQUIRED');
    await write(clients,[fp,fp]);
    await expect(runAuthSetup(input,'plan')).rejects.toThrow('DUPLICATE');
    await write(clients,[fp]);
    await write(input.mapping,{[fp]:{userId:'alice'},['a'.repeat(64)]:{userId:'admin'}});
    await expect(runAuthSetup(input,'apply')).rejects.toThrow('MAPPING_CONFLICT');
    await write(input.mapping,{[fp]:{userId:'alice'}});
    await write(path.join(policyDir,'accounts.json'),{version:1,revision:2,accounts:{},certificates:{
        [fp]:{userId:'other',state:'revoked',issued:false}}});
    await expect(runAuthSetup(input,'apply')).rejects.toThrow('MAPPING_CONFLICT');
    expect(await read(clients)).toEqual([fp]);
});

it('previews without writes, migrates once under the lock and rolls back without restoring legacy credentials', async () => {
    const {input,modules,clients,grants,fp} = await legacy();
    const before = await read(modules), contents = await readdir(path.join(root,'_meta'));
    expect(await runAuthSetup(input,'plan')).toMatchObject({legacyClients:true,userPolicies:1,obsoleteGrants:1});
    expect(await readdir(path.join(root,'_meta'))).toEqual(contents);
    const release = await acquireHostLock(path.join(root,'_meta'));
    try {await expect(runAuthSetup(input,'apply')).rejects.toMatchObject({code:'HOST_LOCK_BUSY'});}
    finally {release();}
    await runAuthSetup(input,'apply');
    const after = await read(modules), revoked = await read(grants);
    expect(after.users[0].actions['mcp.use']).toBe(false);
    expect(after.users[0].allowedToolIds).toEqual([]);
    expect(revoked.grants[0].revokedAt).toBeGreaterThan(1);
    expect(revoked.grants[1].revokedAt).toBe(1);
    expect(await read(clients)).toEqual({[fp]:{userId:'alice'}});
    expect((await lstat(path.join(root,'_meta','http-auth-migration-v1.json'))).mode & 0o777).toBe(0o600);
    await checkAuthRoot(input);
    expect(await runAuthSetup(input,'apply')).toMatchObject({changes:0});
    await runAuthSetup(input,'rollback');
    expect(await read(modules)).toEqual(before);
    expect(await read(grants)).toEqual(revoked);
    expect(await read(clients)).toEqual({[fp]:{userId:'alice'}});
});

it('refuses stale rollback after an intervening policy revision', async () => {
    const {input,modules} = await legacy();
    await runAuthSetup(input,'apply');
    const newer = await read(modules);
    newer.users[0].active = false; newer.users[0].revision++;
    await write(modules,newer);
    await expect(runAuthSetup(input,'rollback')).rejects.toThrow('ROLLBACK_CONFLICT');
    expect(await read(modules)).toEqual(newer);
});

it('validates both directory identities before migrating data even when an alternate home is writable', async () => {
    const {input, clients} = await legacy();
    const alternate = path.join(temp,'other');
    await mkdir(alternate, {mode:0o700});
    await runAuthSetup(input,'apply');
    const prior = await read(clients);
    await write(clients,Object.keys(prior));
    await expect(runAuthSetup({...input,usersDir:alternate},'apply')).rejects.toThrow('UNINITIALIZED');
    expect(await read(clients)).toEqual(Object.keys(prior));
});
