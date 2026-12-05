const redditGate = /identified as a social crawler|blocked by network security|you(?:'|’)ve been blocked|log in or sign up to continue/i;
const discussionHeading = /^(?:#{1,6}\s+)?(?:comments section|all comments)\s*$/i;
const discussionStart = /^(?:#{1,6}\s+)?(?:comments section|join the conversation|add a comment|open comment sort options|all comments)\b/i;
const pageEnd = /^(?:[-*]\s+\[Home\]\(|#{1,6}\s+(?:related posts|more posts you may like|community info)\b)/i;
const discussionControl = /^(?:sort by:?\s*(?:top|best|new|old|controversial|q&a)?|(?:view|show|load) more comments|reply|\[(?:more replies|more comments)\]\([^)]*\))$/i;
const decoration = /^(?:\[[^\]]+\]\(\/r\/[^/)]+\/\?f=flair_name[^)]*\)|\[?(?:share|save|upvote|downvote|report|advertisement)\]?)$/i;

export function isRedditGate(text) {
    return redditGate.test(text.slice(0, 1150));
}

export function redditContent(page) {
    if (isRedditGate(page.text)) return;
    const lines = page.text.split('\n');
    const heading = lines.findIndex(line => /^#\s+\S/.test(line) && !discussionStart.test(line.trim()));
    if (heading < 0 && /^Reddit\s*-/i.test(page.title ?? '')) return;
    const title = heading < 0 ? page.title : lines[heading].replace(/^#\s+/, '').trim();
    const content = lines.slice(heading + 1);
    const bodyEnd = content.findIndex(line => pageEnd.test(line.trim()) || discussionStart.test(line.trim()));
    const body = cleanLines(bodyEnd < 0 ? content : content.slice(0, bodyEnd));
    const discussion = readDiscussion(content);
    if (!body && !discussion && heading < 0) return;
    const summary = articleSummary(body);
    const sections = [
        summary && '## 摘要\n\n' + summary,
        '## 帖子正文\n\n' + (body || '此帖的公开页面未提供可提取的文字正文。请打开原帖查看媒体。'),
        '## 热门讨论\n\n' + (discussion || '公开页面未提供可提取的评论。'),
    ];
    return {title, text: sections.filter(Boolean).join('\n\n'), hasDiscussion: Boolean(discussion)};
}

function readDiscussion(content) {
    const heading = content.findIndex(line => discussionHeading.test(line.trim()));
    const start = heading >= 0 ? heading : content.findIndex(line => discussionStart.test(line.trim()));
    if (start < 0) return '';
    const tail = content.slice(start + 1);
    const end = tail.findIndex(line => pageEnd.test(line.trim()));
    const visible = end < 0 ? tail : tail.slice(0, end);
    return cleanLines(visible.filter(line => !discussionStart.test(line.trim()) && !discussionControl.test(line.trim())));
}

function cleanLines(lines) {
    return lines.filter(line => !decoration.test(line.trim())).join('\n').trim();
}

function articleSummary(text) {
    const prose = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .split(/\n\s*\n/).map(block => block.replace(/^#{1,6}\s+/gm, '').trim())
        .filter(block => !/^(https?:\/\/\S+|[a-z0-9.-]+\.[a-z]{2,}|open)$/i.test(block));
    const summary = prose.join(' ').replace(/\s+/g, ' ').trim();
    if (!summary) return;
    const characters = Array.from(summary);
    return characters.length <= 360 ? summary : characters.slice(0, 359).join('') + '…';
}
