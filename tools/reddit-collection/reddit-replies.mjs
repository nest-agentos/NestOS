import {discussionLines, isRedditGate} from './reddit-content.mjs';
import {failure, fetchPage} from './sharp-search.mjs';

const link = /^\s*\[([^\]]+)\]\(([^\s)]+)\)\s*$/;
const moreReplies = /^(?:(?:load|show|view)\s+)?(?:\d+\s+)?more (?:comments|replies)$/i;
const author = /^(?:\[[^\]]+\]\(\/user\/[\w-]+\/?\)|\[deleted\])$/i;
const timestamp = /^(?:\d+\s*(?:[smhdwy]|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago|just now)\b/i;
const permalink = /^\/r\/([a-z0-9_]+)\/comments\/([a-z0-9]+)\/[^/]+\/([a-z0-9]+)\/?$/i;
const host = 'https://www.reddit.com';
const origins = new Set([host, 'https://old.reddit.com', 'https://reddit.com']);
const maxBranches = 48;
const rateLimit = 'REDDIT_UPSTREAM_HTTP_429';
const unavailableReply = /^(?:REDDIT_REPLY_BRANCH_UNAVAILABLE|REDDIT_FETCH_FAILED|REDDIT_POST_BLOCKED|REDDIT_POST_BODY_UNAVAILABLE|REDDIT_UPSTREAM_HTTP_(?:401|403|404|429))$/;

export function replyLink(value, post) {
    let url;
    try {url = new URL(value, host);} catch {return;}
    if (!origins.has(url.origin) || url.username || url.password) return;
    const path = permalink.exec(url.pathname.toLowerCase());
    if (path?.[1] !== post.community || path[2] !== post.id) return;
    return {id: path[3], url: `${host}/r/${path[1]}/comments/${path[2]}/comment/${path[3]}/`};
}

function scan(page, post) {
    const lines = discussionLines(page.text.split('\n'));
    const branches = new Map(), comments = new Map();
    let current, label, unlinked = false;
    for (const line of lines) {
        const match = link.exec(line), target = match && replyLink(match[2], post);
        if (moreReplies.test(match?.[1] ?? line.trim())) {
            if (target) branches.set(target.id, target);
            else unlinked = true;
            continue;
        }
        if (author.test(line.trim())) {
            if (label) current?.push(label);
            label = line;
            continue;
        }
        if (target && (label || timestamp.test(match[1]))) {
            current = label ? [label, ''] : [];
            comments.set(target.id, current);
            label = undefined;
        }
        if (label && line.trim()) {
            current?.push(label, '');
            label = undefined;
        }
        if (!label) current?.push(line);
    }
    return {branches, comments, unlinked};
}

async function loadBranch(client, post, branch) {
    const page = await fetchPage(client, branch.url);
    if (isRedditGate(page.text) || replyLink(page.url, post)?.id !== branch.id) throw failure('REDDIT_REPLY_BRANCH_UNAVAILABLE');
    const result = scan(page, post);
    if (!result.comments.has(branch.id)) throw failure('REDDIT_REPLY_BRANCH_UNAVAILABLE');
    return result;
}

async function readBranch(client, post, branch, signal) {
    try {return await loadBranch(client, post, {...branch, url: branch.url + '?force-legacy-sct=1'});}
    catch (error) {
        signal?.throwIfAborted();
        if (error.code === rateLimit) throw error;
        return loadBranch(client, post, branch);
    }
}

function mergeBranch(state, branch) {
    const unseen = newComments(branch.comments, state.comments);
    for (const [id, lines] of unseen) {
        state.comments.add(id);
        state.extra.push(lines.join('\n').trim());
    }
    for (const [id, target] of branch.branches) if (!state.visited.has(id)) state.pending.set(id, target);
    state.unlinked ||= branch.unlinked;
}

function newComments(comments, seen) {
    return [...comments].filter(([id]) => !seen.has(id));
}

async function mergeReplies(state, batch, client, post, signal, allowPartial) {
    const results = await Promise.allSettled(batch.map(target => readBranch(client, post, target, signal)));
    for (const result of results) {
        if (result.status === 'fulfilled') mergeBranch(state, result.value);
        else {
            signal?.throwIfAborted();
            if (!allowPartial || !unavailableReply.test(result.reason?.code ?? '')) throw result.reason;
            state.unavailable++;
            if (result.reason.code === rateLimit) state.code = rateLimit;
            else state.code ??= result.reason.code;
        }
    }
}

async function readRecentComments(client, post, seen, signal) {
    if (!post.url) return '';
    const url = new URL(post.url);
    url.searchParams.set('sort', 'new');
    try {
        const page = await fetchPage(client, url.href);
        const returned = new URL(page.url);
        if (returned.origin !== url.origin || returned.pathname !== url.pathname || isRedditGate(page.text)) return '';
        return newComments(scan(page, post).comments, seen).map(([, lines]) => lines.join('\n').trim()).join('\n\n');
    } catch (error) {
        signal?.throwIfAborted();
        if (!error.code?.startsWith('REDDIT_')) throw error;
        return '';
    }
}

export async function expandRedditReplies(page, post, client, signal, allowPartial = false) {
    const root = scan(page, post);
    const state = {comments: new Set(root.comments.keys()), pending: root.branches, visited: new Set(), extra: [], unlinked: root.unlinked, unavailable: 0, code: undefined};
    while (state.pending.size && state.code !== rateLimit) {
        signal?.throwIfAborted();
        const batch = [...state.pending.values()].slice(0, 4);
        if (state.visited.size + batch.length > maxBranches) {
            if (!allowPartial) throw failure('REDDIT_REPLY_BRANCH_LIMIT');
            state.unavailable += state.pending.size;
            state.code ??= 'REDDIT_REPLY_BRANCH_LIMIT';
            break;
        }
        for (const {id} of batch) {
            state.pending.delete(id);
            state.visited.add(id);
        }
        await mergeReplies(state, batch, client, post, signal, allowPartial);
    }
    if (state.unlinked && !allowPartial) throw failure('REDDIT_REPLY_CONTINUATION_UNAVAILABLE');
    const code = state.code ?? (state.unlinked ? 'REDDIT_REPLY_CONTINUATION_UNAVAILABLE' : undefined);
    const recent = allowPartial && code && code !== rateLimit ? await readRecentComments(client, post, state.comments, signal) : '';
    return {text: state.extra.join('\n\n'), recent, branches: state.visited.size, added: state.extra.length, code};
}
