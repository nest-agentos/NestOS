import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {FSError} from '@nestos/vfs-core';

const denied=()=>new FSError('EACCES','Private tunnel identity unavailable');

/** Fixed host-private location. Never accept a key path from a project or resource client. */
export async function tunnelKey(root:string,serverId:string,principalId:string) {
    if(!process.geteuid||!constants.O_NOFOLLOW||!serverId||!principalId)throw denied();
    const name=createHash('sha256').update(JSON.stringify([serverId,principalId])).digest('hex');
    const directory=join(root,'_meta','user-permissions');
    const dir=await lstat(directory).catch(()=>{throw denied();});
    if(!dir.isDirectory()||dir.uid!==process.geteuid()||(dir.mode&0o077))throw denied();
    const file=join(directory,'mcp-tunnel-'+name+'.key');
    const handle=await open(file,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK).catch(()=>{throw denied();});
    try {
        const stat=await handle.stat();
        if(!stat.isFile()||stat.uid!==process.geteuid()||(stat.mode&0o077)||stat.nlink!==1||stat.size!==43)throw denied();
        const value=await handle.readFile('utf8');
        if(!/^[a-zA-Z0-9_-]{43}$/.test(value))throw denied();
        return value;
    } finally {await handle.close();}
}
