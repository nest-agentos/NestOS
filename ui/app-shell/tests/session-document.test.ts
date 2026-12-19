// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {bindSessionDocuments, sessionDocumentRoute} from '../src/projects/session-document';

it('prefers a matching session attachment and falls back only on a miss', async () => {
    const getNode = vi.fn().mockResolvedValueOnce({type: 'file'}).mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('denied'));
    const session = {root: '/folder:x1/session', attachments: {getNode}};
    const resolve = () => sessionDocumentRoute('/doc/design/file.md', '/folder:x1', session);
    expect(await resolve()).toBe('/folder:x1/session/files/attachments/doc/design/file.md');
    expect(getNode).toHaveBeenCalledWith('/doc/design/file.md');
    expect(await resolve()).toBe('/folder:x1/@files/doc/design/file.md');
    await expect(resolve()).rejects.toThrow('denied');
});

it('decodes the clicked link once and rejects traversal before any lookup', async () => {
    const mount = document.createElement('div'), open = vi.fn(), report = vi.fn();
    bindSessionDocuments(mount, open, report);
    mount.innerHTML = '<a href="./doc/a%20b.md#section"><strong>design</strong></a><a href="doc/%2e%2e/private">bad</a>';
    expect(open).not.toHaveBeenCalled();
    mount.querySelector('strong')!.click();
    mount.querySelectorAll('a')[1]!.click();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(open).toHaveBeenCalledExactlyOnceWith('/doc/a b.md', 'section');
});
