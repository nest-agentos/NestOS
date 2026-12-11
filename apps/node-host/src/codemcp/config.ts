import {constants} from 'node:fs';
import {open, readFile, realpath} from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import {z} from 'zod';

export const projectId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i);
const hostname = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/i);
const file = z.string().refine(isAbsolute);
const settings = z.strictObject({
    host: z.string().default('127.0.0.1'), port: z.number().int().min(1).max(65535), authority: z.string().min(1).max(255),
    socket: file, guestName: hostname, guestCA: file, clientCert: file, clientKey: file, publicCert: file, publicKey: file,
    sources: z.array(projectId).min(1).max(64),
    manageVmm: z.boolean().default(false),
});

export async function loadConfig(path: string, authDir: string) {
    const privateDirectory = await realpath(authDir);
    const file = await privateFile(resolve(path), privateDirectory);
    const config = settings.parse(JSON.parse(file.toString('utf8')));
    const url = new URL(`https://${config.authority}`);
    if (url.host !== config.authority || url.pathname !== '/' || url.search || url.hash || url.username || url.password || new Set(config.sources).size !== config.sources.length)
        throw new Error('Invalid CodeMCP authority or sources');
    const [guestCA, clientCert, clientKey, publicCert, publicKey] = await Promise.all([
        readFile(config.guestCA), readFile(config.clientCert), privateFile(config.clientKey, privateDirectory),
        readFile(config.publicCert), privateFile(config.publicKey, privateDirectory),
    ]);
    return {...config, guestCA, clientCert, clientKey, publicCert, publicKey, endpoint: url.origin};
}

async function privateFile(path: string, directory: string) {
    const location = await realpath(path);
    const child = relative(directory, location);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child) || location !== path) throw new Error('Unsafe CodeMCP credential location');
    const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 65536) throw new Error('Unsafe CodeMCP credential file');
        return await file.readFile();
    } finally { await file.close(); }
}
