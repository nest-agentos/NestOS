import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const hash = value => createHash('sha256').update(value).digest('hex');

// Cache only pure compiler results. Vite still resolves imports, runs plugins and links every build.
function load(file, key, counts) {
    try {
        const bytes = readFileSync(file);
        if (bytes.toString('latin1', 0, 64) !== key) return;
        if (bytes.toString('latin1', 64, 128) !== hash(bytes.subarray(128))) throw new Error('checksum');
        const value = JSON.parse(bytes.subarray(128));
        if (typeof value?.code !== 'string') throw new Error('invalid');
        return value;
    } catch (error) {
        if (error.code !== 'ENOENT') counts.invalid++;
    }
}

function store(file, key, result, counts) {
    const tmp = file + '.' + randomUUID();
    try {
        const bytes = JSON.stringify({code: result.code, map: result.map});
        writeFileSync(tmp, key + hash(bytes) + bytes, {mode: 0o600});
        renameSync(tmp, file);
    } catch {
        counts.writeErrors++;
        try {rmSync(tmp, {force: true});} catch { /* A cache write must not block compilation. */ }
    }
}

function wrap(plugin, hook, options, counts) {
    const original = plugin?.[hook];
    const handler = typeof original === 'function' ? original : original?.handler;
    if (!handler) return;
    const cached = async function (code, id, ...rest) {
        const name = hook === 'transform' ? id : id.fileName;
        if (hook === 'transform' && (!path.isAbsolute(name) || !/\.[cm]?tsx?$/.test(name) || name.includes('?')))
            return handler.call(this, code, id, ...rest);
        if (rest[0]?.__vite_skip_esbuild__) return handler.call(this, code, id, ...rest);
        const slot = hash(JSON.stringify([hook, name, rest[0]?.format]));
        const key = hash(options.context + slot + code);
        const file = path.join(options.directory, slot);
        const hit = load(file, key, counts);
        if (hit) {counts.hits++; return hit;}
        const result = await handler.call(this, code, id, ...rest);
        if (typeof result?.code === 'string') {
            counts.compiled++;
            store(file, key, result, counts);
        }
        return result;
    };
    plugin[hook] = typeof original === 'function' ? cached : {...original, handler: cached};
}

export function compilerCache(options) {
    const started = Date.now();
    const metrics = () => ({hits: 0, compiled: 0, invalid: 0, writeErrors: 0});
    const modules = metrics(), chunks = metrics();
    return {
        configResolved(config) {
            try {mkdirSync(options.directory, {recursive: true});}
            catch {modules.writeErrors++; return;}
            const plugin = name => config.plugins.find(item => item.name === name);
            wrap(plugin('vite:esbuild'), 'transform', options, modules);
            wrap(plugin('vite:esbuild-transpile'), 'renderChunk', options, chunks);
        },
        closeBundle() {
            const errors = modules.writeErrors + chunks.writeErrors, invalid = modules.invalid + chunks.invalid;
            const code = errors ? 'HTTP_CACHE_WRITE_FAILED' : invalid ? 'HTTP_CACHE_INVALID' : 'OK';
            console.log(JSON.stringify({operation: 'httpd.build', operationId: options.operationId, stage: 'ui.compiler',
                result: code === 'OK' ? 'success' : 'fallback', code, modules, chunks, durationMs: Date.now() - started}));
        },
    };
}
