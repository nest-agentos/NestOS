import {createPrivateKey} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {createSecureContext} from 'node:tls';

const fields = ['origin', 'caFile', 'certFile', 'keyFile', 'tokenFile'];

function destination(config) {
    const allowed = config.instanceKeyFile === undefined ? fields : [...fields, 'instanceKeyFile'];
    if (Object.keys(config).length !== allowed.length || !allowed.every(k => typeof config[k] === 'string'))
        throw new Error('MCP_CONFIG_FIELDS');
    if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?\/?$/i.test(config.origin))
        throw new Error('MCP_CONFIG_ORIGIN');
    const url = new URL(config.origin);
    if (url.port === '0') throw new Error('MCP_CONFIG_PORT');
    return {hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 443)};
}

async function privateFile(path, max = 128 * 1024) {
    if (!isAbsolute(path) || !constants.O_NOFOLLOW || !process.geteuid) throw new Error('MCP_CONFIG_PATH');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== process.geteuid() || ![0o400, 0o600].includes(stat.mode & 0o7777))
            throw new Error('MCP_CONFIG_PERMISSIONS');
        if (stat.size === 0 || stat.size > max) throw new Error('MCP_CONFIG_SIZE');
        const bytes = Buffer.alloc(stat.size);
        const {bytesRead} = await file.read(bytes);
        if (bytesRead !== stat.size) throw new Error('MCP_CONFIG_READ');
        return bytes;
    } finally {
        await file.close();
    }
}

export async function loadConfig(path, makeContext = createSecureContext) {
    const config = JSON.parse(await privateFile(path, 4096));
    const host = destination(config);
    const [ca, cert, key, raw] = await Promise.all([privateFile(config.caFile), privateFile(config.certFile),
        privateFile(config.keyFile), privateFile(config.tokenFile, 128)]);
    const token = raw.toString().replace(/\r?\n$/, '');
    if (!/^nmg_[a-zA-Z0-9_-]{43}$/.test(token)) throw new Error('MCP_CONFIG_TOKEN');
    const secureContext = makeContext({ca, cert, key, minVersion: 'TLSv1.2'});
    if (!config.instanceKeyFile) return {...host, secureContext, token};
    const instanceKey = createPrivateKey(await privateFile(config.instanceKeyFile, 4096));
    if (instanceKey.asymmetricKeyType !== 'ed25519') throw new Error('MCP_INSTANCE_KEY');
    return {...host, secureContext, token, instanceKey};
}
