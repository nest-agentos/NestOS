import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzip, gunzipSync, brotliDecompressSync, brotliCompress, brotliCompressSync, createBrotliDecompress, constants } from 'node:zlib';
import type { ServerResponse } from 'node:http';
import { serveStatic } from '@nestos/node-host/http';

vi.mock('node:zlib', async original => {
    const actual = await original<typeof import('node:zlib')>();
    return {...actual, gzip: vi.fn(actual.gzip), brotliCompress: vi.fn(actual.brotliCompress), createBrotliDecompress: vi.fn(actual.createBrotliDecompress)};
});
let directory: string;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), 'nestos-assets-')); await mkdir(path.join(directory, 'assets')); vi.clearAllMocks(); });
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

const content = Buffer.from(Array.from({length: 450}, (_, i) => `export const label${i} = "entry ${i}";\n`).join(''));
const prebuilt = brotliCompressSync(content, {params: {[constants.BROTLI_PARAM_QUALITY]: 10}});
const url = '/assets/startup-abcD_1-2.js';
async function request(file: string, encoding = 'br', tag?: string, method = 'GET') {
    const reply = response();
    await serveStatic(reply as unknown as ServerResponse, method, directory, file, encoding, tag);
    const [status, headers] = reply.writeHead.mock.calls[0];
    return {status, headers, body: reply.end.mock.calls[0][0]};
}

it.each(['js', 'css', 'mjs'])('uses and caches a verified build variant for hashed %s', async ext => {
    const asset = url.replace(/js$/, ext);
    await writeFile(directory + asset, content);
    await writeFile(directory + asset + '.br', prebuilt);
    const [first, concurrent] = await Promise.all([request(asset), request(asset)]);
    expect(first.body).toEqual(prebuilt); expect(concurrent.body).toEqual(prebuilt);
    expect(first.headers).toMatchObject({'Content-Encoding': 'br', 'Content-Length': prebuilt.length, Vary: 'Accept-Encoding'});
    expect(first.headers['Cache-Control']).toContain('immutable');
    const tag = first.headers.ETag;
    expect(await request(asset, 'br', tag, 'HEAD')).toMatchObject({status: 304, body: undefined});
    const gz = await request(asset, 'br;q=0, gzip', tag);
    expect(gz.status).toBe(200); expect(gz.headers.ETag).not.toBe(tag); expect(gunzipSync(gz.body)).toEqual(content);
    expect((await request(asset, 'identity', tag)).body).toEqual(content);
    expect(createBrotliDecompress).toHaveBeenCalledOnce();
    expect(brotliCompress).not.toHaveBeenCalled();
});

it('rechecks a build variant against the new source when the source changes', async () => {
    await writeFile(directory + url, content);
    await writeFile(directory + url + '.br', prebuilt);
    const first = await request(url);
    const updated = Buffer.concat([content, Buffer.from('// new revision')]);
    await writeFile(directory + url, updated);
    const next = await request(url, 'br', first.headers.ETag);
    expect(next.status).toBe(200); expect(next.headers.ETag).not.toBe(first.headers.ETag);
    expect(brotliDecompressSync(next.body)).toEqual(updated);
    expect(brotliCompress).toHaveBeenCalledOnce();
});

it.each([
    ['missing', undefined], ['invalid', Buffer.from('broken')], ['truncated', prebuilt.subarray(0, -1)],
    ['trailing data', Buffer.concat([prebuilt, Buffer.from('extra')])],
    ['wrong source', brotliCompressSync(Buffer.alloc(content.length))],
    ['excess output', brotliCompressSync(Buffer.concat([content, Buffer.alloc(256 * 1024)]))],
] as const)('falls back to runtime Brotli for %s', async (_, variant) => {
    await writeFile(directory + url, content);
    if (variant) await writeFile(directory + url + '.br', variant);
    const reply = await request(url);
    expect(reply.body).toEqual(brotliCompressSync(content, {params: {[constants.BROTLI_PARAM_QUALITY]: 5}}));
    expect(brotliCompress).toHaveBeenCalledOnce();
});

it.each([
    ['/assets/unhashed.js', content, prebuilt], ['/index.html', content, prebuilt],
    ['/assets/app-abcdefgh.json', content, prebuilt], ['/assets/nested/app-abcdefgh.js', content, prebuilt],
    [url, Buffer.alloc(4096), prebuilt], [url, Buffer.alloc(4 * 1024 * 1024 + 1), prebuilt],
    [url, Buffer.alloc(3 * 1024 * 1024), Buffer.alloc(2 * 1024 * 1024 + 1)],
] as const)('skips ineligible build variants for %s', async (file, source, variant) => {
    await mkdir(path.dirname(directory + file), {recursive: true});
    await writeFile(directory + file, source); await writeFile(directory + file + '.br', variant);
    const reply = await request(file);
    expect(brotliDecompressSync(reply.body).equals(source)).toBe(true);
    expect(createBrotliDecompress).not.toHaveBeenCalled();
});

it('does not follow sibling symlinks or expose the Brotli file or its aliases', async () => {
    const outside = directory + '.outside', sidecar = directory + url + '.br';
    await writeFile(directory + url, content);
    try {
        await writeFile(outside, prebuilt); await symlink(outside, sidecar);
        expect(brotliDecompressSync((await request(url)).body)).toEqual(content);
        expect(createBrotliDecompress).not.toHaveBeenCalled();
        await rm(sidecar); await writeFile(sidecar, prebuilt);
        await symlink(sidecar, directory + '/alias.js');
        for (const asset of [url + '.br', url + '%2Ebr', '/alias.js'])
            await expect(request(asset, 'identity')).rejects.toMatchObject({code: 'ENOENT'});
    } finally { await rm(outside, {force: true}); }
});
