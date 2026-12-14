import {mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {SecureContext} from 'node:tls';
import {expect, it, vi} from 'vitest';
import {createCertificates} from '../src/http/create-certificates';
import {sniCertificate} from '../src/http/sni-certificate';

it('selects SANs only, retains a valid context on failed reload and falls back after removal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nestos-sni-'));
    const dir = join(root, 'certs'), file = join(dir, 'sni.pem');
    try {
        await createCertificates(dir, ['web.example.org']);
        const select = sniCertificate(file, await readFile(join(dir, 'ca.crt')));
        const lookup = (name: string) => new Promise<SecureContext | undefined>((resolve, reject) =>
            select(name, (error, context) => error ? reject(error) : resolve(context)));
        const clock = vi.spyOn(Date, 'now');
        expect(await lookup('web.example.org')).toBeUndefined();
        await writeFile(file, Buffer.concat(await Promise.all(['server.crt','server.key'].map(f => readFile(join(dir, f))))), {mode: 0o600});
        clock.mockReturnValue(Date.now() + 6000);
        const [a,b] = await Promise.all([lookup('web.example.org'), lookup('WEB.EXAMPLE.ORG')]);
        expect(a).toBeDefined();
        expect(a).toBe(b);
        expect(await lookup('other.example.org')).toBeUndefined();
        await writeFile(file, 'invalid');
        clock.mockReturnValue(Date.now() + 6000);
        expect(await lookup('web.example.org')).toBe(a);
        await unlink(file);
        clock.mockReturnValue(Date.now() + 6000);
        expect(await lookup('web.example.org')).toBeUndefined();
    } finally {vi.restoreAllMocks(); await rm(root, {recursive:true, force:true});}
});
