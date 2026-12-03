const redditGate = /identified as a social crawler|blocked by network security|you(?:'|’)ve been blocked|log in or sign up to continue/i;
const endOfPost = /^(?:#{1,6}\s+)?(?:comments section|join the conversation|add a comment|open comment sort options)\b|^-\s+\[Home\]\(/i;
const decoration = /^(?:\[[^\]]+\]\(\/r\/[^/)]+\/\?f=flair_name[^)]*\)|\[?(?:share|save|upvote|downvote|report|advertisement)\]?)$/i;

export function isRedditGate(text) {
    return redditGate.test(text.slice(0, 1150));
}

export function redditContent(page) {
    if (isRedditGate(page.text)) return;
    const lines = page.text.split('\n');
    const heading = lines.findIndex(line => /^#\s+\S/.test(line));
    if (heading < 0 && /^Reddit\s*-/i.test(page.title ?? '')) return;
    const title = heading < 0 ? page.title : lines[heading].replace(/^#\s+/, '').trim();
    const bodyLines = lines.slice(heading + 1);
    const end = bodyLines.findIndex(line => endOfPost.test(line.trim()));
    const body = (end < 0 ? bodyLines : bodyLines.slice(0, end)).filter(line => !decoration.test(line.trim())).join('\n').trim();
    if (!body) return heading < 0 ? undefined
        : {title, text: '## 帖子正文\n\n此帖的公开页面未提供可提取的文字正文。请打开原帖查看媒体。'};
    const summary = articleSummary(body);
    return {title, text: (summary ? '## 摘要\n\n' + summary + '\n\n' : '') + '## 帖子正文\n\n' + body};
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
