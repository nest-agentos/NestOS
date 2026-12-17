import test from 'node:test';
import assert from 'node:assert/strict';
import {collectReddit} from './archive.mjs';
import {serverQueue} from './server-queue.mjs';

test('serializes one server, overlaps different servers and honors server cooldown', async () => {
    let now = 100, release;
    const queue = serverQueue(() => now, async ms => {now += ms;});
    const a = 'https://example.org/', b = 'https://another.org/';
    const events = [];
    const first = queue(a, undefined, () => new Promise(resolve => {events.push('a'); release = resolve;}));
    const second = queue(a + 'post', undefined, () => events.push('second'));
    await queue(b, undefined, () => events.push('b'));
    assert.deepEqual(events, ['a', 'b']);
    release();
    await Promise.all([first,second]);
    assert.ok(now >= 3100 && now <= 5100);
    await assert.rejects(queue(a, undefined, () => {throw Object.assign(new Error(), {code:'REDDIT_UPSTREAM_HTTP_429',retryAt:123456});}));
    await assert.rejects(queue(a, undefined, () => assert.fail()), {retryAt:123456});
    now = 123457;
    await queue(a, undefined, () => events.push('resumed'));
});

function fixture() {
    const files = new Map(), progress = [];
    let checkpoint;
    const vfs = {
        readFile(path) {return files.get(path);},
        writeFile(path, body) {files.set(path,body);},
        isFileSuppressed(path) {return path === 'reddit/p8.email';},
        async saveCollectionCheckpoint(value, view) {checkpoint = value; progress.push(view);},
        async readCollectionCheckpoint() {return checkpoint;},
    };
    return {files, progress, vfs};
}

test('freezes fifty unique Hot posts, resumes only pending items and replaces matching IDs on the next cycle', async () => {
    const {files, progress, vfs} = fixture();
    const args = {mode:'hot',sources:['https://www.reddit.com/r/example/new/'],limit:50};
    let round = 1, lists = 0, first = 0;
    const client = {async connect() {}, async call(_, {url}) {
        assert.doesNotMatch(url, /\/new\/|sort=new/);
        if (!url.includes('/comments/')) {
            lists++;
            const offset = url.includes('after=') ? 24 : 0;
            return url+'\n\n'+Array.from({length:26},(_,i) => '[post](/r/example/comments/p'+(offset+i)+'/topic/)').join('\n');
        }
        if (url.includes('/p0/')) first++;
        if (round === 1 && url.includes('/p4/')) throw Object.assign(new Error(),{code:'ECONFLICT'});
        return url+'\n\n# Topic\n\nVersion '+round+'\n\n## Comments Section\n\nOne reply';
    }};
    const run = operationId => collectReddit(args,{vfs,operationId},client);
    await assert.rejects(run('a'), {code:'REDDIT_REFRESH_ECONFLICT'});
    assert.equal(progress.at(-1).processed,4);
    round++;
    const saved = await run('a');
    assert.equal(saved.collection.total,50);
    assert.equal(saved.written,49);
    assert.equal(first,1);
    assert.equal(lists,3);
    assert.equal(files.has('reddit/p8.email'),false);
    assert.match(files.get('reddit/p0.email'), /Version 1/);
    await run('b');
    assert.match(files.get('reddit/p0.email'), /Version 2/);
    assert.equal(first,2);
    assert.equal(files.size,50);
});
