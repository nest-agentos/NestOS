import {expect, it, vi} from 'vitest';
import {openTagLanding} from '../src/host/tag-landing';
import type {OpenViewRequest} from '@nestos/app-contracts/services';

it.each(['first', 'list'] as const)('reads one authorized workbench page for %s', async tagLanding => {
    const rows = [{kind: 'session', path: '/folder:x1/@harness/codex/s1'}];
    const readWorkbenchTags = vi.fn(async () => ({rows}));
    const open = vi.fn(async (_request: OpenViewRequest) => ({} as never));
    const result = await openTagLanding({readWorkbenchTags} as never, {tagLanding, documents: [], workbench: {}}, open);
    expect(result.initialTags?.rows).toEqual(rows);
    expect(readWorkbenchTags).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    const request = open.mock.calls[0]![0];
    expect(request.resourceId).toBe(tagLanding === 'first' ? rows[0]!.path : undefined);
    if (tagLanding === 'first') expect(request.initialPage).toEqual({sidebar: false, composer: true});
});
