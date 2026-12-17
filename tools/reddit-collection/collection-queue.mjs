import {blocked} from './server-queue.mjs';
import {failure} from './sharp-search.mjs';

export function collectionQueue(context) {
    const {vfs, operationId, signal} = context;
    const started = Date.now();
    let state, lastNotice = 0;
    async function checkpoint(nextAt, cooldown = false, stage = 'reading') {
        if (!state || !vfs.saveCollectionCheckpoint) return;
        const {posts, progress} = state;
        const current = {...progress, stage: cooldown ? 'paused' : posts.length ? stage : 'done', complete: !posts.length, nextAt, cooldown};
        await vfs.saveCollectionCheckpoint(JSON.stringify({...state, nextAt: cooldown ? nextAt : undefined}), current);
        lastNotice = Date.now();
    }
    async function waiting(nextAt, cooldown, replies) {
        if (cooldown || Date.now() - lastNotice > 10000) await checkpoint(nextAt, cooldown, replies ? 'replies' : 'reading');
    }
    async function restore() {
        const raw = await vfs.readCollectionCheckpoint?.();
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (saved.version !== 1 || (!saved.posts.length && saved.operationId !== operationId)) return;
        state = {...saved, operationId};
        return state;
    }
    function begin(posts) {
        state = {version: 1, operationId, posts, progress: {version: 1, processed: 0, batchCount: 0,
            partial: 0, comments: 0, total: posts.length}, partialReplies: 0, withDiscussion: 0};
        return checkpoint();
    }
    return {waiting, restore, begin, process: save => processQueue(state, save, signal, checkpoint, started, context)};
}

async function processQueue(state, save, signal, checkpoint, started, context) {
    const {posts, progress} = state;
    let nextAt = state.nextAt > Date.now() ? state.nextAt : undefined;
    // Leave room for an in-flight post and its folded replies before yielding the next slice.
    const budget = Math.max(60000, (context.timeoutMs ?? 120000) - 400000);
    while (posts.length && !nextAt) {
        signal?.throwIfAborted();
        try {
            const item = await save(posts[0]);
            record(state, item);
            posts.shift();
            if (blocked(item?.replyCode)) nextAt = item.retryAt ?? Date.now() + 3600000;
        } catch (error) {
            signal?.throwIfAborted();
            if (blocked(error.code)) nextAt = error.retryAt ?? Date.now() + 3600000;
            else if (posts.length + progress.processed > 1 && /^REDDIT_(?:UPSTREAM_HTTP_404|POST_BODY_UNAVAILABLE|POST_TOO_LARGE|FETCH_FAILED)$/.test(error.code)) {
                progress.processed++;
                progress.partial++;
                posts.shift();
                console.warn('[RedditCollection]', JSON.stringify({operation:'reddit.collect', operationId:context.operationId,
                    stage:'post', result:'partial', code:error.code, durationMs:Date.now()-started}));
            } else throw error;
        }
        await checkpoint(nextAt, !!nextAt);
        if (Date.now() - started >= budget && context.vfs.saveCollectionCheckpoint) break;
    }
    return result(state, nextAt, context);
}

function result(state, nextAt, context) {
    const {posts, progress} = state;
    if (nextAt && !context.vfs.saveCollectionCheckpoint && !progress.processed) throw failure('REDDIT_POST_BLOCKED');
    return {written: progress.batchCount, skipped: progress.processed - progress.batchCount,
        withDiscussion: state.withDiscussion, withoutDiscussion: progress.batchCount - state.withDiscussion,
        partialReplies: state.partialReplies, collection: {...progress, stage: posts.length ? 'paused' : 'done', complete: !posts.length, nextAt, cooldown: !!nextAt}};
}

function record(state, item) {
    const p = state.progress;
    p.processed++;
    if (!item) return;
    if (item.written) {
        p.batchCount++;
        if (item.hasDiscussion) state.withDiscussion++;
    }
    p.comments += item.comments;
    if (item.replyCode) state.partialReplies++;
    if (item.replyCode || !item.hasBody || !item.hasDiscussion || item.incomplete) p.partial++;
}
