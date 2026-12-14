import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzip, gunzipSync, brotliDecompressSync } from 'node:zlib';
import type { ServerResponse } from 'node:http';
import { serveStatic } from '@nestos/node-host/http';

vi.mock('node:zlib', async original => { const actual = await original<typeof import('node:zlib')>(); return { ...actual, gzip: vi.fn(actual.gzip) }; });
let directory: string;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), 'nestos-assets-')); await mkdir(path.join(directory, 'assets')); vi.mocked(gzip).mockClear(); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
function response() { return { writeHead: vi.fn(), end: vi.fn() }; }
it('reuses compressed hashed assets and honors conditional requests', async () => {
    await writeFile(path.join(directory, 'assets/app-abcdefgh.js'), 'const text = "cached";');
    const first = response(); await serveStatic(first as unknown as ServerResponse, 'GET', directory, '/assets/app-abcdefgh.js', true);
    const headers = first.writeHead.mock.calls[0][1]; expect(headers['Cache-Control']).toContain('immutable');
    expect(gunzipSync(first.end.mock.calls[0][0]).toString()).toContain('cached');
    const second = response(); await serveStatic(second as unknown as ServerResponse, 'GET', directory, '/assets/app-abcdefgh.js', true, headers.ETag);
    expect(second.writeHead.mock.calls[0][0]).toBe(304); expect(second.end).toHaveBeenCalledWith();
    expect(gzip).toHaveBeenCalledOnce();
    const plain = response(); await serveStatic(plain as unknown as ServerResponse, 'HEAD', directory, '/assets/app-abcdefgh.js', false);
    expect(plain.writeHead.mock.calls[0][1].ETag).not.toBe(headers.ETag); expect(plain.end).toHaveBeenCalledWith();
});
it('revalidates HTML and refreshes cached bytes after a deployment', async () => {
    await writeFile(path.join(directory, 'index.html'), '<title>before</title>');
    const first = response(); await serveStatic(first as unknown as ServerResponse, 'GET', directory, '/', false);
    const headers = first.writeHead.mock.calls[0][1]; expect(headers['Cache-Control']).toBe('private, no-cache');
    await writeFile(path.join(directory, 'index.html'), '<title>after deployment</title>');
    const second = response(); await serveStatic(second as unknown as ServerResponse, 'GET', directory, '/', false, headers.ETag);
    expect(second.writeHead.mock.calls[0][0]).toBe(200); expect(second.end.mock.calls[0][0].toString()).toContain('after deployment');
    expect(second.writeHead.mock.calls[0][1].ETag).not.toBe(headers.ETag);
});

it('negotiates Brotli and keeps validators separate for each wire representation', async () => {
    const content = 'export const label = "repeatable module";\n'.repeat(1000);
    await writeFile(path.join(directory, 'assets/app-abcdefgh.js'), content);
    const br = response(); await serveStatic(br as unknown as ServerResponse, 'GET', directory, '/assets/app-abcdefgh.js', 'gzip, deflate, br');
    const headers = br.writeHead.mock.calls[0][1];
    expect(headers['Content-Encoding']).toBe('br'); expect(headers.Vary).toBe('Accept-Encoding');
    expect(brotliDecompressSync(br.end.mock.calls[0][0]).toString()).toBe(content);
    const gzipReply = response(); await serveStatic(gzipReply as unknown as ServerResponse, 'GET', directory, '/assets/app-abcdefgh.js', 'br;q=0,gzip;q=1', headers.ETag);
    expect(gzipReply.writeHead.mock.calls[0][0]).toBe(200); expect(gzipReply.writeHead.mock.calls[0][1]['Content-Encoding']).toBe('gzip');
    const head = response(); await serveStatic(head as unknown as ServerResponse, 'HEAD', directory, '/assets/app-abcdefgh.js', 'br', headers.ETag);
    expect(head.writeHead.mock.calls[0][0]).toBe(304); expect(head.end).toHaveBeenCalledWith();
});
it.each(['br;q=0,gzip;q=0', 'br;q=invalid', '*;q=0', 'identity;q=1,br;q=0.5'])('does not apply an excluded encoding: %s', async accept => {
    await writeFile(path.join(directory, 'index.html'), '<title>Identity</title>');
    const reply = response(); await serveStatic(reply as unknown as ServerResponse, 'GET', directory, '/', accept);
    expect(reply.writeHead.mock.calls[0][1]['Content-Encoding']).toBeUndefined();
    expect(reply.end.mock.calls[0][0].toString()).toBe('<title>Identity</title>');
});
it('serves ECMAScript module workers with a JavaScript MIME type',async()=>{
    await writeFile(path.join(directory,'assets/worker-abcdefgh.mjs'),'export {}');
    const result=response();
    await serveStatic(result as unknown as ServerResponse,'GET',directory,'/assets/worker-abcdefgh.mjs',false);
    expect(result.writeHead.mock.calls[0][1]['Content-Type']).toContain('text/javascript');
});
