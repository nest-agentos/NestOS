import {afterEach, expect, it, vi} from 'vitest';
import {mkdtemp, mkdir, readFile, rename, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PathChecks} from '../../node-host/src/storage/path-checks';
import {UserFiles} from '../../node-host/src/storage/user-files';

const directories: string[] = [];
afterEach(async () => {vi.restoreAllMocks(); await Promise.all(directories.splice(0).map(directory => rm(directory, {recursive: true, force: true})));});
async function fixture() {
    const home = await mkdtemp(path.join(tmpdir(), 'nestos-path-policy-')); directories.push(home);
    const state = path.join(home, '.nestos/state'); await mkdir(path.join(home, 'docs'), {recursive: true});
    await writeFile(path.join(home, 'docs/a.txt'), 'safe');
    const logical = path.join(state, 'home/admin/docs/a.txt');
    return {home, state, logical};
}
it('shares physical probes within a batch and reads new facts after the batch ends', async () => {
    const {home} = await fixture(), inspect = vi.fn(async (_value: string) => ({isSymbolicLink: () => false}) as never);
    const checks = new PathChecks(inspect), probes = new Map();
    await Promise.all([checks.check(home, path.join(home, 'docs/a.txt'), probes), checks.check(home, path.join(home, 'docs/b.txt'), probes)]);
    expect(inspect.mock.calls.map(([value]) => value)).toEqual([path.join(home, 'docs'), path.join(home, 'docs/a.txt'), path.join(home, 'docs/b.txt')]);
    await checks.check(home, path.join(home, 'docs/a.txt'));
    expect(inspect).toHaveBeenCalledTimes(5);
});
it('revalidates a replaced ancestor in strict mode and rejects reads and writes through it', async () => {
    const {home, state, logical} = await fixture(), files = new UserFiles(state, home, true);
    expect(new TextDecoder().decode((await files.readFile(logical))!)).toBe('safe');
    await rename(path.join(home, 'docs'), path.join(home, 'original'));
    await symlink(path.join(home, 'original'), path.join(home, 'docs'));
    await expect(files.readFile(logical)).rejects.toMatchObject({code: 'EACCES'});
    await expect(files.writeFile(logical, new TextEncoder().encode('blocked').buffer)).rejects.toMatchObject({code: 'EACCES'});
    expect(await readFile(path.join(home, 'original/a.txt'), 'utf8')).toBe('safe');
});
it('skips physical prefix walks in normal mode while retaining lexical user boundaries', async () => {
    const {home, state, logical} = await fixture(), checks = vi.spyOn(PathChecks.prototype, 'check'), files = new UserFiles(state, home, false);
    expect(new TextDecoder().decode((await files.readFile(logical))!)).toBe('safe');
    expect((await files.statMany([logical, logical]))[0]?.isFile).toBe(true);
    expect(checks).not.toHaveBeenCalled();
    await expect(files.readFile(path.join(home, '../outside'))).rejects.toMatchObject({code: 'EACCES'});
    await expect(files.readFile(path.join(state, 'home/admin/.nestos/private'))).rejects.toMatchObject({code: 'EACCES'});
});

it('reports a non-empty directory deletion failure and preserves its contents', async () => {
    const {home, state, logical} = await fixture(), files = new UserFiles(state, home, false);
    const directory = path.dirname(logical);
    await expect(files.rmdir(directory)).rejects.toMatchObject({code:'ENOTEMPTY'});
    expect(await readFile(path.join(home, 'docs/a.txt'), 'utf8')).toBe('safe');
    await files.unlink(logical);
    await files.rmdir(directory);
    expect(await files.exists(directory)).toBe(false);
});

it('preserves private modes and authorized paths on whole-file replacement', async () => {
    const {home, state, logical} = await fixture();
    const files = new UserFiles(state, home, true), stagingDir = path.join(home, '.nestos/meta');
    await mkdir(stagingDir, {recursive: true});
    const name = 'z'.repeat(240), file = path.join(path.dirname(logical), 'nested', name);
    await files.writeFile(file, Uint8Array.of(65).buffer, {stagingDir});
    const parent = path.join(home, 'docs/nested');
    expect(await readFile(path.join(parent, name), 'utf8')).toBe('A');
    if (process.platform !== 'win32') {
        expect((await stat(parent)).mode & 0o077).toBe(0);
        expect((await stat(path.join(parent, name))).mode & 0o077).toBe(0);
    }
    await expect(files.writeFile(file, new ArrayBuffer(0), {stagingDir: tmpdir()})).rejects.toMatchObject({code: 'EACCES'});
    expect(await readFile(path.join(parent, name), 'utf8')).toBe('A');
});

it('uses the authorized document mapping for staged patches, versions and range reads', async () => {
    const {home, state, logical} = await fixture();
    const files = new UserFiles(state, home, true);
    const before = await files.statWithRevision(logical);
    expect((await files.statMany([logical]))[0]?.version).toBe(before?.version);
    const meta = path.join(home, '.nestos/meta');
    await mkdir(meta, {recursive: true});
    const patch = await files.stageFilePatch(logical, Uint8Array.of(33), {position: 'append', stagingDir: meta});
    expect(patch.version).toBe(before?.version);
    expect(patch.revision).toBe(before?.revision);
    expect((await files.readDir(path.dirname(logical))).map(item => item.name)).toEqual(['a.txt']);
    expect(await readFile(path.join(home, 'docs/a.txt'), 'utf8')).toBe('safe');
    try { await patch.publish(); } finally { await patch.discard(); }
    expect((await files.stat(logical))?.version).not.toBe(before?.version);
    const range = await files.readFileRange(logical, 3, Number.MAX_SAFE_INTEGER);
    expect(new TextDecoder().decode(range!)).toBe('e!');
    if (process.platform !== 'win32') expect((await stat(path.join(home, 'docs/a.txt'))).mode & 0o077).toBe(0);
    const privatePath = path.join(state, 'home/admin/.nestos/private');
    await expect(files.stageFilePatch(privatePath, new Uint8Array(), {position: 'append'})).rejects.toMatchObject({code: 'EACCES'});
    await expect(files.stageFilePatch(logical, new Uint8Array(), {position: 'append', stagingDir: tmpdir()})).rejects.toMatchObject({code: 'EACCES'});
});

it.each([true, false])('applies private home filtering before the directory page limit in strict mode %s', async strict => {
    const {home, state} = await fixture(), files = new UserFiles(state, home, strict);
    const logicalHome = path.join(state, 'home/admin');
    await mkdir(state, {recursive: true});
    await mkdir(path.join(home, 'more'));
    const first = await files.readDirPage(logicalHome, {limit: 1});
    const rest = await files.readDirPage(logicalHome, {limit: 3, after: first.next});
    expect([...first.names, ...rest.names].sort()).toEqual(['docs', 'more']);
    expect(first.next).toBe(first.names[0]);
    expect(rest.next).toBeUndefined();
    await expect(files.readDirPage(logicalHome, {limit: 1, after: '.nestos'})).rejects.toMatchObject({code: 'ECONFLICT'});
    await expect(files.readDirPage(path.join(logicalHome, '.nestos'), {limit: 1})).rejects.toMatchObject({code: 'EACCES'});
    await expect(files.readDirPage(path.join(home, '..'), {limit: 1})).rejects.toMatchObject({code: 'EACCES'});
});
