import assert from 'node:assert/strict';
import test from 'node:test';
import {collectReddit, redditListing, redditPost} from './archive.mjs';
import {articleUrl, collectWeb} from './web-archive.mjs';
import {redditContent} from './reddit-content.mjs';
import {expandRedditReplies} from './reddit-replies.mjs';
import {fetchPage, sharpSearchClient} from './sharp-search.mjs';

test('follows nested public Reddit replies, keeping each comment once', async () => {
    const path = '/r/example/comments/abc/comment/';
    const post = {community: 'example', id: 'abc'};
    const comment = id => `[${id}](/user/${id}/)\n\n[1h ago](${path}${id}/)\n\nBody ${id}\n`;
    const more = (id, root = path) => `[More replies](${root}${id}/?force-legacy-sct=1)\n`;
    const page = text => ({text: '# Comments Section\n\n' + text});
    const requested = [];
    const client = {async call(_name, {url}) {
        const id = /comment\/([^/]+)/.exec(url)[1];
        assert.equal(new URL(url).search, '?force-legacy-sct=1');
        requested.push(id);
        const text = id === 'parent' ? comment('parent') + comment('child') + more('parent') + more('child') :
            comment('child') + comment('grandchild');
        return url + '\n\n' + page(text).text;
    }};
    const root = page(comment('parent') + more('parent') + more('parent'));
    const result = await expandRedditReplies(root, post, client);
    assert.deepEqual(requested, ['parent', 'child']);
    assert.equal(result.added, 2);
    assert.match(result.text, /Body child[\s\S]+Body grandchild/);
    assert.doesNotMatch(result.text, /Body parent|More replies/);
    await assert.rejects(expandRedditReplies(page(comment('parent') + more('other', path.replace('abc', 'another'))), post, client),
        {code: 'REDDIT_REPLY_CONTINUATION_UNAVAILABLE'});
    assert.deepEqual(requested, ['parent', 'child']);
});

test('falls back to the canonical thread when the legacy page omits the requested comment', async () => {
    const path = '/r/example/comments/abc/comment/';
    const heading = '## Comments Section\n\n';
    const comment = id => `[${id}](/user/${id}/)\n\n[1h ago](${path}${id}/)\n\nBody ${id}\n\n`;
    const root = {text: `${heading}${comment('parent')}[More replies](${path}parent/)`};
    const urls = [];
    const client = {async call(_name, {url}) {
        urls.push(url);
        const comments = new URL(url).search ? comment('unrelated') : comment('parent') + comment('child');
        return `${url}\n\n${heading}${comments}`;
    }};
    const result = await expandRedditReplies(root, {community: 'example', id: 'abc'}, client);
    assert.deepEqual(urls, [
        `https://www.reddit.com${path}parent/?force-legacy-sct=1`,
        `https://www.reddit.com${path}parent/`,
    ]);
    assert.equal(result.added, 1);
    assert.match(result.text, /Body child/);
    assert.doesNotMatch(result.text, /Body unrelated/);
});

test('expands duplicate legacy and canonical links through one canonical request', async () => {
    const path = '/r/example/comments/abc/';
    const legacy = `https://old.reddit.com${path}title/parent/?context=3`;
    const canonical = `https://www.reddit.com${path}comment/parent/`;
    const heading = '## Comments Section\n\n';
    const root = {text: `${heading}[More replies](${legacy})\n[More replies](${canonical})`};
    const urls = [];
    const client = {async call(_name, {url}) {
        urls.push(url);
        const parent = `[User](/user/user/)\n\n[1h ago](${legacy})\n\nParent reply.`;
        return `${legacy}\n\n${heading}${parent}`;
    }};
    const result = await expandRedditReplies(root, {community: 'example', id: 'abc'}, client);
    assert.deepEqual(urls, [canonical + '?force-legacy-sct=1']);
    assert.equal(result.added, 1);
    assert.match(result.text, /Parent reply\./);
});

test('archives the same reply and retains the same mail identity for either link layout', async () => {
    const root = 'https://www.reddit.com/r/example/comments/abc/';
    const post = root + 'title/';
    const comment = id => `[User](/user/user/)\n\n[Comment](${root}comment/${id}/)\n\nReply ${id}.`;
    const archives = [];
    for (const branch of [root + 'comment/child/', root + 'title/child/']) {
        const files = new Map();
        const vfs = {
            async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
            async writeFile(path, content) {files.set(path, content);},
        };
        const client = {async connect() {}, async call(_name, {url}) {
            const rootPage = url === post + '?sort=top';
            const target = rootPage ? url : branch;
            const discussion = rootPage ?
                comment('parent') + `\n\n[More replies](${branch})` : comment('child');
            return `${target}\n\n# Example\n\nPost text.\n\n## Comments Section\n\n${discussion}`;
        }};
        const options = {mode: 'links', urls: [post], limit: 1, replaceExisting: true};
        const result = await collectReddit(options, {vfs, operationId: 'comment-link-parity'}, client);
        assert.equal(result.written, 1);
        const mail = files.get('reddit/abc.email');
        assert.match(mail, /Reply parent\.[\s\S]+Reply child\./);
        archives.push(mail.replace(/^Date: .+\n/m, ''));
    }
    assert.equal(archives[0], archives[1]);
});

test('reports an exhausted branch fetch without discarding other available comments', async () => {
    const post = {community: 'example', id: 'abc'};
    const root = {text: '## Comments Section\n\n[More replies](/r/example/comments/abc/comment/unavailable/)'};
    const client = {async call() {throw Object.assign(new Error(), {code: 'REDDIT_FETCH_FAILED'});}};
    const result = await expandRedditReplies(root, post, client, undefined, true);
    assert.equal(result.code, 'REDDIT_FETCH_FAILED');
    assert.equal(result.branches, 1);
    await assert.rejects(expandRedditReplies(root, post, client), {code: 'REDDIT_FETCH_FAILED'});
});

test('stops reply requests when Reddit rate limits a branch', async () => {
    const post = {community: 'example', id: 'abc', url: 'https://www.reddit.com/r/example/comments/abc/title/'};
    const root = {text: '## Comments Section\n\n[More replies](/r/example/comments/abc/comment/limited/)'};
    let calls = 0;
    const client = {async call() {
        calls++;
        throw Object.assign(new Error(), {code: 'REDDIT_UPSTREAM_HTTP_429'});
    }};
    const result = await expandRedditReplies(root, post, client, undefined, true);
    assert.equal(calls, 1);
    assert.equal(result.code, 'REDDIT_UPSTREAM_HTTP_429');
    assert.equal(result.comments, 0);
});

test('joins both page formats without dropping a real content newline', async () => {
    const url = 'https://example.org/page';
    for (const separator of ['\n', '\n\n']) {
        const client = {async call(_tool, {offset}) {
            return offset ? 'ending' :
                url + '\n\n🦀\n' + separator + '[Characters 0-2 of 8. Use offset=2 to continue]';
        }};
        assert.equal((await fetchPage(client, url)).text, '🦀\nending');
    }
});

test('reads all pages of an archive within its byte budget', async () => {
    const url = 'https://example.org/large-table';
    let calls = 0;
    const fetch = text => fetchPage({async call(_tool, {offset = 0}) {
        calls++;
        const end = Math.min(offset + 40_000, text.length);
        const page = text.slice(offset, end);
        const rest = end < text.length ? `\n[Characters ${offset}-${end} of ${text.length}. Use offset=${end} to continue]` : '';
        return (offset ? '' : `${url}\n\n`) + page + rest;
    }}, url);
    const text = 'row\n'.repeat(110_000) + 'last row';
    assert.equal((await fetch(text)).text, text);
    assert.equal(calls, 12);
    await assert.rejects(fetch('a'.repeat(500_000)), {code: 'REDDIT_POST_TOO_LARGE'});
});

test('requests larger pages only when the server advertises support', async () => {
    const url = 'https://example.org/article';
    for (const advertised of [undefined, 120_000]) {
        const requests = [];
        const client = sharpSearchClient(undefined, async (_endpoint, {body}) => {
            const {id, method, params} = JSON.parse(body);
            requests.push({method, params});
            if (method === 'notifications/initialized') return new Response(null, {status: 202});
            const experimental = advertised && {'sp-searchc.fetch': {maxCharacters: advertised}};
            const result = method === 'initialize' ? {protocolVersion: '2025-11-25', capabilities: {tools: {}, experimental}} :
                {content: [{type: 'text', text: `${url}\n\nContent`}]};
            return Response.json({jsonrpc: '2.0', id, result});
        });
        await client.connect();
        assert.equal((await fetchPage(client, url)).text, 'Content');
        assert.deepEqual(requests.map(x => x.method), ['initialize', 'notifications/initialized', 'tools/call']);
        assert.deepEqual(requests.at(-1).params.arguments, advertised ? {url, maxCharacters: advertised} : {url});
    }
});

test('rejects a continuation that skips content', async () => {
    const url = 'https://example.org/article';
    const client = {async call(_tool, {offset}) {
        return offset ? 'c\n[Characters 2-3 of 5. Use offset=3 to continue]' :
            `${url}\n\na\n[Characters 0-1 of 5. Use offset=1 to continue]`;
    }};
    await assert.rejects(fetchPage(client, url), {code: 'REDDIT_MCP_PAGE_INVALID'});
});

test('archives discussion without sponsored blocks or per-request search IDs', () => {
    const ids = '&cId=5cb65a79-2208-4ac1-a8be-dd0ec2adf566&iId=36aec9bb-b140-46b8-8b9e-677c7966cdb4';
    const content = redditContent({text: [
        '# Title', '', '[Search](/search/?q=topic' + ids + '&sort=new)', '',
        '## Comments Section', '', '[first](/user/first/)', '', 'A genuine reply', '',
        '[sponsor](/user/sponsor/)', '', '• [Ad](/user/sponsor/)', '', 'Sponsored message', '',
        '[second](/user/second/)', '', 'A second reply',
    ].join('\n')});
    assert.ok(content.hasDiscussion);
    assert.match(content.text, /\[Search\]\(\/search\/\?q=topic&sort=new\)/);
    assert.match(content.text, /A genuine reply\n\n\[second\]/);
    assert.match(content.text, /A second reply/);
    assert.doesNotMatch(content.text, /Sponsored message|\/user\/sponsor|cId=|iId=/);
});

test('uses Hot for the public home and accepts multiple subreddit spellings', () => {
    assert.deepEqual(redditListing('LocalLLaMA'), redditListing('https://www.reddit.com/r/LocalLLaMA/'));
    assert.deepEqual(redditListing('https://www.reddit.com/?feed=home'), {url: 'https://www.reddit.com/hot/'});
    assert.equal(redditPost('/r/singularity/comments/ABC/title/', 'singularity').id, 'abc');
    assert.equal(redditPost('https://example.org/r/singularity/comments/abc/'), undefined);
});

test('dispatches the hot listing while honoring an explicit source order', async () => {
    const visited = [];
    const files = new Map();
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const client = {async connect() {}, async call(_tool, {url}) {
        visited.push(url);
        if (url.endsWith('/localllama/hot/')) return url + '\n\n[Post](/r/LocalLLaMA/comments/abc/title/)';
        if (url.endsWith('/singularity/hot/')) return url + '\n\n[Post](/r/singularity/comments/xyz/title/)';
        return '# A post\n' + url + '\n\nBody';
    }};
    const sources = ['LocalLLaMA', 'https://www.reddit.com/r/singularity/top/'];
    assert.equal((await collectReddit({mode: 'hot', sources, limit: 2}, {operationId: 'hot', vfs}, client)).written, 2);
    assert.deepEqual(visited.filter(url => url.endsWith('/hot/')), ['https://www.reddit.com/r/localllama/hot/', 'https://www.reddit.com/r/singularity/hot/']);
});

test('archives relative Reddit links once across listings and repeated runs', async () => {
    const files = new Map(), requests = [];
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const client = {async connect() {}, async call(_tool, {url}) {
        if (url.includes('/comments/')) {requests.push(url); return '# A post\n' + url + '\n\nBody';}
        return url + '\n\n[Post](/r/LocalLLaMA/comments/abc/title/)';
    }};
    const args = {mode: 'latest', sources: ['LocalLLaMA', 'https://www.reddit.com/?feed=home'], limit: 5};
    assert.equal((await collectReddit(args, {operationId: 'first', vfs}, client)).written, 1);
    assert.equal((await collectReddit(args, {operationId: 'second', vfs}, client)).written, 1);
    assert.equal(requests.length, 2);
    assert.match(files.get('reddit/abc.email'), /Message-ID: <abc@reddit\.com>/);
    assert.match(files.get('reddit/abc.email'), /## 帖子正文\n\nBody/);
});

test('normalizes only known tracking fields and scopes articles to the selected domain', () => {
    assert.equal(articleUrl('https://medium.com/@author/article?utm_test=a&view=2#part', 'medium.com'),
        'https://medium.com/@author/article?view=2');
    assert.equal(articleUrl('https://notmedium.com/@author/article', 'medium.com'), undefined);
});

test('upgrades a body-only archive using the full permalink and preserves popular comments', async () => {
    const permalink = 'https://www.reddit.com/r/singularity/comments/abc/the_article/';
    const filename = 'reddit/abc.email';
    const files = new Map([[filename, ['Subject: Existing title', 'Date: 2026-12-03T04:00:00.000Z', 'Message-ID: <abc@reddit.com>',
        'X-NestOS-Reddit-Format: 2', '', '## 帖子正文', '', 'Old excerpt.', '',
        '## 热门讨论', '', '公开页面未提供可提取的评论。'].join('\n')]]);
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const client = {async connect() {}, async call(_method, {url}) {
        if (url.endsWith('/hot/')) return url + '\n\n[An article](' + permalink + ')';
        assert.equal(url, permalink + '?sort=top');
        return '# Reddit - The heart of the internet\n' + url + '\n\nSkip to main content\n\n# An article\n\nThe real excerpt.\n\n-   [Home](/?feed=home)\n\nOpen comment sort options\n\nSort for this post\n\n#  Comments Section\n\n[u/example](/user/example/)\n\nA popular reply.\n\n[More replies](/comment/abc/)\n\n- [Home](/?feed=home)';
    }};
    const args = {mode: 'latest', sources: ['singularity'], limit: 1};
    const report = await collectReddit(args, {operationId: 'repair', vfs}, client);
    assert.deepEqual([report.written, report.withDiscussion, report.withoutDiscussion], [1, 1, 0]);
    const mail = files.get(filename);
    assert.match(mail, /^Subject: Existing title\n/);
    assert.match(mail, /Date: 2026-12-03T04:00:00\.000Z/);
    assert.match(mail, /## 帖子正文\n\nThe real excerpt\./);
    assert.doesNotMatch(mail, /## 摘要/);
    assert.match(mail, /## 热门讨论\n\n\[u\/example\]\(\/user\/example\/\)\n\nA popular reply\./);
    assert.doesNotMatch(mail, /Open comment sort options|Sort for this post|More replies|Old excerpt|Skip to main content|feed=home/);
    assert.match(mail, /X-NestOS-Reddit-Format: 3/);
});

test('rejects an HTTP-success crawler page as an unavailable post', async () => {
    const files = new Map();
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const url = 'https://www.reddit.com/r/singularity/comments/abc/the_article/';
    const client = {async connect() {}, async call() {return url + '\n\nYour user agent has been identified as a social crawler.';}};
    await assert.rejects(collectReddit({mode: 'links', urls: [url], limit: 1}, {operationId: 'blocked', vfs}, client), {code:'REDDIT_POST_BLOCKED'});
    assert.ok(!files.has('reddit/abc.email'));
});

test('refreshes a queued archived post before consulting its normal listing', async () => {
    const url = 'https://www.reddit.com/r/singularity/comments/abc/title/';
    const filename = 'reddit/abc.email', operationId = 'latest-operation';
    const files = new Map([[filename, 'Subject: Original subject\nDate: 2026-12-06T00:00:00.000Z\n'
        + 'Message-ID: <abc@reddit.com>\nX-NestOS-Reddit-Format: 3\n\n' + url + '\n\n## 摘要\n\nOld']]);
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
        async pendingMailRefresh() {return [{path: filename, operationId}];},
        async publishMailRefresh(path, id, value) {
            assert.equal(path, filename); assert.equal(id, operationId);
            files.set(path, value);
            return 'published';
        },
    };
    const client = {async connect() {}, async call(_name, {url: requested}) {
        assert.equal(requested, url + '?sort=top');
        return '# New title\n' + url + '\n\nThe latest body.';
    }};
    const result = await collectReddit({mode: 'latest', sources: ['unrelated'], limit: 1}, {operationId: 'run', vfs}, client);
    assert.equal(result.written, 1);
    assert.match(files.get(filename), /^Subject: Original subject\n/);
    assert.match(files.get(filename), /Date: 2026-12-06T00:00:00.000Z/);
    assert.match(files.get(filename), /## 帖子正文\n\nThe latest body/);
    assert.doesNotMatch(files.get(filename), /摘要|\bOld\b/);
});

test('marks a valid title-only Reddit page without inventing an excerpt', () => {
    const post = redditContent({title:'Reddit - The heart of the internet',
        text:'# Image post\n\n[AI](/r/singularity/?f=flair_name%3A%22AI%22)\n\n- [Home](/?feed=home)'});
    assert.equal(post.title, 'Image post');
    assert.match(post.text, /未提供可提取的文字正文/);
    assert.doesNotMatch(post.text, /摘要|feed=home/);
});

test('continues a web search after an article redirects out of scope', async () => {
    const files = new Map();
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const client = {async connect() {}, async call(tool, {url}) {
        if (tool === 'search') return 'https://medium.com/redirect\nhttps://medium.com/article';
        const target = url.endsWith('/redirect') ? 'https://example.org/article' : url;
        return '# An article\n' + target + '\n\nBody';
    }};
    const args = {site: 'medium.com', mode: 'search', query: 'example', limit: 1};
    const result = await collectWeb(args, {operationId: 'search', vfs}, client);
    assert.equal(result.written, 1);
    assert.equal(result.unavailable, 1);
    assert.equal([...files.keys()].filter(path => path.endsWith('.email')).length, 1);
});

test('replaces a directly downloaded Reddit post without resetting its archive identity', async () => {
    const url = 'https://www.reddit.com/r/LocalLLaMA/comments/abc/title/';
    const file = 'reddit/abc.email', date = '2026-12-03T04:00:00.000Z';
    const original = 'Subject: Original\nDate: ' + date + '\nMessage-ID: <abc@reddit.com>\nX-NestOS-Reddit-Format: 3\n\n' + url + '\n\n## 热门讨论\n\nOld reply';
    const files = new Map([[file, original]]);
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const fetch = async text => collectReddit({mode: 'links', urls: [url], limit: 1, replaceExisting: true},
        {vfs, operationId: 'replace-test'}, {async connect() {}, async call() {return url + '\n\n' + text;}});
    await assert.rejects(fetch('# New title\n\nNo comments copied'), {code: 'REDDIT_DISCUSSION_UNAVAILABLE'});
    assert.equal(files.get(file), original);
    assert.equal((await fetch('# New title\n\nNew body\n\n## Comments Section\n\nNew reply')).written, 1);
    assert.match(files.get(file), /^Subject: Original\n/);
    assert.ok(files.get(file).includes('Date: ' + date));
    assert.match(files.get(file), /New body[\s\S]+New reply/);
    assert.doesNotMatch(files.get(file), /Old reply/);
    files.delete(file);
    vfs.isFileSuppressed = async path => path === file;
    assert.equal((await fetch('# Restored title\n\nRestored body')).written, 1);
    assert.match(files.get(file), /^Subject: Restored title\n/);
});

test('replaces a web archive at its canonical path and keeps its original subject and date', async () => {
    const url = 'https://example.org/article', files = new Map();
    let draft = 'Initial body', title = 'Original title';
    const vfs = {
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, value) {files.set(path, value);},
    };
    const context = {vfs, operationId: 'replace-web'};
    const args = {mode: 'links', urls: [url], limit: 1, site: 'example.org'};
    const client = {async connect() {}, async call() {return '# ' + title + '\n' + url + '\n\n' + draft;}};
    assert.equal((await collectWeb(args, context, client)).written, 1);
    const path = [...files.keys()].find(key => key.endsWith('.email'));
    const date = files.get(path).match(/^Date: .+$/m)?.[0];
    draft = 'Updated body'; title = 'Updated title';
    assert.equal((await collectWeb({...args, replaceExisting: true}, context, client)).written, 1);
    assert.equal([...files.keys()].filter(key => key.endsWith('.email')).length, 1);
    assert.match(files.get(path), /^Subject: Original title\n/);
    assert.equal(files.get(path).match(/^Date: .+$/m)?.[0], date);
    assert.ok(files.get(path).endsWith('Updated body'));
    files.delete(path);
    vfs.isFileSuppressed = async file => file === path;
    assert.equal((await collectWeb(args, context, client)).written, 0);
    assert.equal((await collectWeb({...args, replaceExisting: true}, context, client)).written, 1);
    assert.ok(files.get(path).endsWith('Updated body'));
});

test('supplements an incomplete first archive without overwriting an existing one', async () => {
    const url = 'https://www.reddit.com/r/devops/comments/1yhu6us/what_separates_a_junior_engineer_that_uses_al/';
    const branch = '/r/devops/comments/1yhu6us/comment/19txm5vroccp0/';
    const files = new Map(), path = 'reddit/1yhu6us.email';
    const vfs = {
        async readFile(key) {if (files.has(key)) return files.get(key); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(key, content) {files.set(key, content);},
    };
    const visible = '[User](/user/user/)\n\n[1h ago](/r/devops/comments/1yhu6us/comment/visible/)\n\nA visible comment.\n\n';
    const recent = '[Second](/user/second/)\n\n[Comment](/r/devops/comments/1yhu6us/comment/recent/)\n\nA newer comment.';
    const requests = [];
    const client = {async connect() {}, async call(_name, {url}) {
        requests.push(url);
        const body = url.includes('/comment/') ? '# Post with no branch comments\n\nPost text' :
            '# Post\n\nPost text\n\n## Comments Section\n\n' + visible +
                (url.endsWith('?sort=new') ? recent : '[More replies](' + branch + ')');
        return url + '\n\n' + body;
    }};
    const args = {mode: 'links', urls: [url], limit: 1, replaceExisting: true};
    const result = await collectReddit(args, {operationId: 'first-download', vfs}, client);
    assert.equal(result.written, 1);
    assert.equal(result.partialReplies, 1);
    const content = files.get(path);
    assert.equal(content.match(/A visible comment/g)?.length, 1);
    assert.doesNotMatch(content, /按最新排序补采|A newer comment/);
    assert.match(content, /部分折叠回复不可用/);
    await assert.rejects(collectReddit(args, {operationId: 'redownload', vfs}, client), {code: 'REDDIT_REPLY_BRANCH_UNAVAILABLE'});
    assert.equal(files.get(path), content);
    assert.equal(requests.filter(url => url.endsWith('?sort=new')).length, 0);
});
