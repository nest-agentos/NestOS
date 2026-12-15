import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod,link,mkdir,mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {expect,it} from 'vitest';
import {tunnelKey} from '../src/http/mcp-tunnel-key';

it.skipIf(!process.geteuid)('pins independent tunnel keys, refuses replacement and rejects shared permissions',async()=>{
    const root=await mkdtemp(join(tmpdir(),'proxy-identity-'));
    const directory=join(root,'_meta','user-permissions');
    const script=fileURLToPath(new URL('../../../tools/mcp-stdio/tunnel-key.mjs',import.meta.url));
    const create=()=>promisify(execFile)(process.execPath,[script,root,'node-a','alice']);
    const read=()=>tunnelKey(root,'node-a','alice');
    try {
        await mkdir(directory,{recursive:true,mode:0o700});
        const {stdout,stderr}=await create();
        const key=await read();
        expect(stderr).toBe('');
        expect(stdout.trim()).toBe(createHash('sha256').update(key).digest('hex'));
        await expect(create()).rejects.toMatchObject({code:1});
        expect(await read()).toBe(key);
        await expect(tunnelKey(root,'node-b','alice')).rejects.toMatchObject({code:'EACCES'});
        await expect(tunnelKey(root,'node-a','bob')).rejects.toMatchObject({code:'EACCES'});
        const file=join(directory,(await readdir(directory))[0]);
        await chmod(file,0o644);
        await expect(read()).rejects.toMatchObject({code:'EACCES'});
        await chmod(file,0o600);
        await link(file,join(directory,'duplicate'));
        await expect(read()).rejects.toMatchObject({code:'EACCES'});
    } finally {await rm(root,{recursive:true,force:true});}
});
