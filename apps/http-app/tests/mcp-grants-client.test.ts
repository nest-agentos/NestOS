import {expect, it, vi} from 'vitest';
import {MCP_GRANTS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import {cellsIdentities} from '../src/client/user-permissions';

it('requests grants through the authenticated permissions client without caching, redirects or auto-replay', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({grants: [], canIssue: true}))
        .mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce(Response.json({revoked: true}));
    const api = cellsIdentities(fetcher).mcpGrants!, {signal} = new AbortController();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(api.list('list-id', signal)).resolves.toEqual({grants: [], canIssue: true});
    const grant = {sessionId: 'session', branch: 'main', clientId: 'desktop', ttlSeconds: 600, scopes: ['session.read' as const], operationId: 'issue-id'};
    await expect(api.issue(grant, signal)).rejects.toThrow('response lost');
    await expect(api.revoke('grant-id', 'revoke-id', signal)).resolves.toEqual({revoked: true});
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetcher.mock.calls) {
        expect(url).toBe(MCP_GRANTS_ENDPOINT);
        expect(init).toMatchObject({signal, method: 'POST', cache: 'no-store', redirect: 'error', headers: {'Content-Type': 'application/json'}});
    }
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        {action: 'list', operationId: 'list-id'}, {action: 'issue', ...grant}, {action: 'revoke', id: 'grant-id', operationId: 'revoke-id'},
    ]);
});
