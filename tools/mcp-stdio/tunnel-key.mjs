import {randomBytes,createHash} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {open,lstat} from 'node:fs/promises';

const hash=value=>createHash('sha256').update(value).digest('hex');
async function create([root,server,principal,...rest]) {
    if(!root||!isAbsolute(root)||!server||!principal||rest.length||!process.geteuid)throw new Error();
    const directory=join(root,'_meta','user-permissions');
    const stat=await lstat(directory);
    if(!stat.isDirectory()||stat.uid!==process.geteuid()||(stat.mode&0o077))throw new Error();
    const file=join(directory,'mcp-tunnel-'+hash(JSON.stringify([server,principal]))+'.key');
    const key=randomBytes(32).toString('base64url');
    const handle=await open(file,'wx',0o600);
    try {await handle.writeFile(key);await handle.sync();}
    finally {await handle.close();}
    process.stdout.write(hash(key)+'\n');
}
await create(process.argv.slice(2)).catch(()=>{
    process.stderr.write('MCP_TUNNEL_KEY_CREATE_FAILED\n');
    process.exitCode=1;
});
