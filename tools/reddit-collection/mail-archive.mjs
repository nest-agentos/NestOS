import {createHash} from 'node:crypto';
import {failure} from './sharp-search.mjs';

export function linksIn(text) {
    return text.match(/https?:\/\/[^\s<>"'()[\]]+/gi) ?? [];
}

export async function readExisting(vfs, path, maxBytes) {
    try {return await vfs.readFile(path, {maxBytes});}
    catch (error) {if (error?.code === 'ENOENT') return undefined; throw failure('REDDIT_ARCHIVE_READ_FAILED');}
}

export async function writeArchive(vfs, path, value, expected) {
    try {
        if (path.endsWith('.email') && vfs.publishFile) {
            if (!expected) return await vfs.publishFile(path, value) === 'published';
            const digest = expected.content !== undefined ? createHash('sha256').update(expected.content).digest('hex') : null;
            return await vfs.publishFile(path, value, digest) === 'published';
        }
        if (expected && await readExisting(vfs, path, 512 * 1024) !== expected.content) throw failure('ECONFLICT');
        await vfs.writeFile(path, value);
        return true;
    }
    catch (error) {
        const code = ['EACCES', 'ENOENT', 'ENOSPC', 'EROFS', 'ECONFLICT'].includes(error?.code) ? '_' + error.code : '';
        throw failure('ARCHIVE_WRITE_FAILED' + code);
    }
}

export function mailHeaders(existing, messageId) {
    const lines = existing?.split(/\r?\n\r?\n/, 1)[0];
    const get = name => lines?.split(/\r?\n/).find(line => line.toLowerCase().startsWith(name + ':'))?.slice(name.length + 1).trim();
    return {lines, subject: get('subject'), date: get('date'), matches: get('message-id') === '<' + messageId + '>'};
}

export function header(value) {
    return String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim().slice(0, 900);
}

export function archiveEmail(post, page, sender, account, date = new Date().toISOString(), extraHeaders = []) {
    const subject = header(page.title || post.url);
    return ['Subject: ' + subject, 'From: ' + header(sender), 'To: ' + header(account),
        'Date: ' + header(date), 'Content-Type: text/markdown', 'Message-ID: <' + post.id + '@' + post.site + '>', ...extraHeaders, '', post.url, '', page.text].join('\n');
}
