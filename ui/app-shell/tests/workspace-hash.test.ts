import {readableWorkspaceHash, workspaceHash} from '@nestos/app-contracts/routing';
import {expect, it} from 'vitest';
import {parseWorkspaceHash} from '../src/navigation/workspace-hash';

const thread = (source: string, subject: string) => '/threads/' + encodeURIComponent(JSON.stringify([source, subject]));

it.each([
    ['private', '/2026-09-25 16-03-49.private', '#/private/2026-09-25%2016-03-49.private'],
    ['private', '/目录/a?#%2F.private', '#/private/%E7%9B%AE%E5%BD%95/a%3F%23%252F.private'],
    ['notes', '/folder/note.md', '#/notes/folder/note.md'],
    ['kanban', '/board/development/@decision', '#/kanban/board/development/@decision'],
    ['kanban', '/board/a%2Fb/@record/i%3F%23', '#/kanban/board/a%2Fb/@record/i%3F%23'],
    ['toolbox', '/cells/54c2d9c7-3bde-44df-a03d-46e755d70c98', '#/toolbox/cells/54c2d9c7-3bde-44df-a03d-46e755d70c98'],
    ['toolbox', '/agents/name%252F', '#/toolbox/agents/name%252F'],
    ['emails', thread('/reddit', 'a handful of ai companies'), '#/emails/threads/reddit/a%20handful%20of%20ai%20companies'],
    ['emails', thread('/some mail/team', 'a/b? #%20'), '#/emails/threads/some%20mail/team/a%2Fb%3F%20%23%2520'],
    ['emails', thread('/', ''), '#/emails/threads/'],
])('opens old and readable %s links for %s', (slug, resource, hash) => {
    const target = {slug, resource};
    expect(workspaceHash(slug, resource)).toBe(hash);
    expect(parseWorkspaceHash(hash, 'start')).toEqual(target);
    expect(parseWorkspaceHash(`#/${slug}/${encodeURIComponent(resource)}`, 'start')).toEqual(target);
});

it.each(['workbench', 'private', 'notes', 'kanban', 'toolbox', 'emails'])('uses the bare workspace address at the %s root', slug => {
    const hash = workspaceHash(slug, '/');
    expect(hash).toBe('#/' + slug);
    expect(parseWorkspaceHash(hash, 'start')).toEqual({slug, resource: slug === 'workbench' ? '/' : undefined});
    expect(parseWorkspaceHash(hash + '/%2F', 'start')).toEqual({slug, resource: '/'});
});

it('shares readable filenames without unescaping syntax, control characters or literal escapes', () => {
    const path = '/目录/数学题 ?#%2F.md';
    const hash = readableWorkspaceHash(workspaceHash('notes', path));
    expect(hash).toBe('#/notes/目录/数学题%20%3F%23%252F.md');
    expect(parseWorkspaceHash(new URL(hash, 'https://example.org').hash, 'start').resource).toBe(path);
    expect(readableWorkspaceHash('%E2%80%AE%A0%FF%AB%2F')).toBe('%E2%80%AE%A0%FF%AB%2F');
    expect(readableWorkspaceHash('%E2%80%AE')).toBe('%E2%80%AE');
});
