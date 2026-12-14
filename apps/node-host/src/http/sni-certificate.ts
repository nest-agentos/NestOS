import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {randomUUID, X509Certificate} from 'node:crypto';
import {createSecureContext, type SecureContext, type TlsOptions} from 'node:tls';

type Entry = {leaf: X509Certificate; context: SecureContext};

async function load(path: string, ca: Buffer): Promise<Entry> {
    const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await input.stat();
        if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.())
            throw new Error('SNI_FILE_UNSAFE');
        const pem = await input.readFile();
        const leaf = new X509Certificate(pem);
        if (Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) throw new Error('SNI_EXPIRED');
        return {leaf, context: createSecureContext({key: pem, cert: pem, ca, minVersion: 'TLSv1.2'})};
    } finally {await input.close();}
}

/** One optional, atomically replaced certificate bundle. Never derive a path from client input. */
export function sniCertificate(path: string, ca: Buffer): NonNullable<TlsOptions['SNICallback']> {
    let current: Entry | undefined, pending: Promise<void> | undefined, deadline = 0;
    function refresh() {
        if (pending || Date.now() < deadline) return pending;
        const started = Date.now();
        pending = load(path, ca).then(value => {current = value;}).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') {current = undefined; return;}
            console.warn('http.sni', {operationId: randomUUID(), stage: 'reload', result: 'failure',
                code: error.code ?? 'SNI_CERTIFICATE_INVALID', durationMs: Date.now() - started});
        }).finally(() => {deadline = Date.now() + 5000; pending = undefined;});
        return pending;
    }
    return (name, done) => {
        void Promise.resolve(refresh()).then(() => {
            const selected = current?.leaf.checkHost(name, {subject: 'never', wildcards: false});
            return selected ? current?.context : undefined;
        }).then(ctx => done(null, ctx), () => done(new Error('SNI_NAME_INVALID')));
    };
}
