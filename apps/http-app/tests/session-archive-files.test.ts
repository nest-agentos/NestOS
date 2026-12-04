import {afterEach, expect, it} from 'vitest';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {sessionArchiveFiles} from '../../node-host/src/http/session-archive-files';

const roots: string[] = [];
const account = async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nestos-archive-account-'));
    roots.push(root);
    return root;
};
afterEach(async () => {await Promise.all(roots.splice(0).map(root => rm(root, {recursive: true, force: true})));});

it('overwrites the account-private YAML at a stable path and checks its current contents', async () => {
    const [first, second] = await Promise.all([account(), account()]);
    const files = sessionArchiveFiles(first), id = ['room', 'project', '123'];
    const original = await files.write(id, 'title: first\n');
    const rewritten = await files.write(id, 'title: updated\n');
    expect(rewritten.filename).toBe(original.filename);
    expect((await stat(path.join(first, 'sessions'))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(first, 'sessions', original.filename))).mode & 0o777).toBe(0o600);
    expect(await files.verify(id, original.digest)).toBe(false);
    expect(await files.verify(id, rewritten.digest)).toBe(true);
    expect(await sessionArchiveFiles(second).verify(id, rewritten.digest)).toBe(false);
    expect(await readFile(path.join(first, 'sessions', original.filename), 'utf8')).toBe('title: updated\n');
    await writeFile(path.join(first, 'sessions', original.filename), 'title: modified\n');
    expect(await files.verify(id, rewritten.digest)).toBe(false);
});
