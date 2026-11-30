import {expect, it, vi} from 'vitest';
import type {ProjectService} from '@nestos/app-contracts/services';
import type {ISessionRepository} from '@nestos/llm-session/contracts';
import {readSessionReference} from '../src/session/chat-reference';

it('quotes only the project-authorized native digest and ignores messages from an active turn', async () => {
    const digest = vi.fn(async () => ({session: {title: 'Review', activeTurnId: 'active'},
        revision: 'snapshot', messages: [{role: 'user', text: 'Question', turnId: 'complete'}, {role: 'assistant', text: 'Final answer', turnId: 'complete'},
            {role: 'assistant', text: 'Unfinished answer', turnId: 'active'}], omittedUnclassified: 2, nextCursor: 'older'}));
    const close = vi.fn(async () => {}), projectHarness = vi.fn(async () => ({digest, close, read: () => {throw new Error('Unexpected raw history');}}));
    const projects = {remoteMounts: {projectHarness}} as unknown as ProjectService;
    const context = {projects, repository: {} as ISessionRepository};
    const value = await readSessionReference(context, 'allowed', {kind: 'native-session', id: '["codex","native-session"]'});
    expect(projectHarness).toHaveBeenCalledWith('allowed', {requireRegistered: true, timeoutMs: 8000});
    expect(digest).toHaveBeenCalledWith('codex', 'native-session', {timeoutMs: 8000});
    expect(value).toMatchObject({title: 'Review', head: 'snapshot', truncated: true});
    expect(value.markdown).toContain('Question');
    expect(value.markdown).toContain('Final answer');
    expect(value.markdown).not.toContain('Unfinished');
    expect(close).toHaveBeenCalledOnce();
});
