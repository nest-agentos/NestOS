// @vitest-environment jsdom
import {beforeEach, afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {McpGrantInfo} from '@nestos/app-contracts/user-permissions';
import {showMcpGrants} from '../src/superadmin/mcp-grants';

const grant: McpGrantInfo = {id: 'grant-1', sessionId: 's', branch: 'main', clientId: 'desktop',
    scopes: ['session.read'], createdAt: Date.now(), expiresAt: Date.now() + 600000};

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {this.open = true;};
    HTMLDialogElement.prototype.close = function () {this.open = false; this.dispatchEvent(new Event('close'));};
});
afterEach(() => {document.body.replaceChildren(); vi.restoreAllMocks();});

async function setup(canOperate = true, grants: McpGrantInfo[] = []) {
    const mcpGrants = {
        bindProxy: vi.fn(async () => ({token:'nmp_'+'a'.repeat(43),endpoint:'https://example.test/api/mcp',expiresAt:grant.expiresAt})),
        release: vi.fn(async () => ({approved:true as const})),
        list: vi.fn(async () => ({grants: [...grants], canIssue: true})),
        issue: vi.fn(async () => ({grant, token: 'one-time-value'})),
        revoke: vi.fn(async () => ({revoked: true as const})),
    };
    const port = {listResources: vi.fn(async () => ({items: [{ref: {kind: 'audit' as const, scope: 'audit', id: '1'},
        title: 'mcp.grant', subtitle: '<img src=q>', metadata:{deniedLayer:'disclosure',durationMs:17}, availableActions: []}], countExact: true, scanned: 1, complete: true, authorizationRevision: 1}))};
    const controller = new AbortController();
    const done = showMcpGrants({sessionId: 's', branch: 'main', title: '<script>bad</script>', canOperate, port, mcpGrants}, controller.signal);
    const root = document.querySelector<HTMLDialogElement>('dialog')!;
    const issue = root.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await vi.waitFor(() => expect(issue.disabled).toBe(false));
    root.querySelector<HTMLInputElement>('[name=client]')!.value = 'desktop';
    root.querySelector<HTMLInputElement>('[value="session.read"]')!.checked = true;
    return {root, ...mcpGrants, ...port, done, controller, submit: issue};
}

it('issues credentials for the current branch exactly once, clears the display and revokes them', async () => {
    const ui = await setup();
    ui.submit.click();
    ui.submit.click();
    const field = ui.root.querySelector<HTMLInputElement>('[data-secret] input')!;
    await vi.waitFor(() => expect(field.value).toBe('one-time-value'));
    expect(ui.issue).toHaveBeenCalledExactlyOnceWith({clientId: 'desktop', sessionId: 's', branch: 'main', scopes: ['session.read'],
        ttlSeconds: 900, operationId: expect.any(String)}, expect.any(AbortSignal));
    expect(ui.root.innerHTML).not.toContain('one-time-value');
    expect(ui.root.querySelector('script')).toBeNull();
    ui.root.querySelector<HTMLButtonElement>('[data-action=revoke]')!.click();
    await vi.waitFor(() => expect(ui.root.textContent).toContain(t('mcpGrants.revoked')));
    expect(field.value).toBe('');
    expect(ui.revoke).toHaveBeenCalledExactlyOnceWith('grant-1', expect.any(String), expect.any(AbortSignal));
    expect(ui.root.querySelector('[data-action=revoke]')).toBeNull();
    ui.controller.abort();
    await ui.done;
    expect(ui.root.isConnected).toBe(false);
});

it('loads only on demand, hides elevated actions and escapes audit records', async () => {
    const ui = await setup(false, [{...grant, invalidated: true}]);
    expect(ui.root.querySelector('[value$=".propose"],[value="analysis.run"]')).toBeNull();
    expect(ui.root.querySelector('[value="session.catalog.read"]')).toBeTruthy();
    expect(ui.root.querySelector('[data-action=revoke]')).toBeNull();
    expect(ui.root.textContent).toContain(t('mcpGrants.invalidated'));
    expect(ui.listResources).not.toHaveBeenCalled();
    ui.root.querySelector<HTMLButtonElement>('[data-action=audit]')!.click();
    await vi.waitFor(() => expect(ui.root.textContent).toContain('mcp.grant'));
    expect(ui.root.textContent).toContain('17 ms');
    expect(ui.root.textContent).toContain('disclosure');
    expect(ui.listResources).toHaveBeenCalledExactlyOnceWith({kind: 'audit', query: 'mcp', limit: 20});
    expect(ui.root.querySelector('img')).toBeNull();
    ui.controller.abort();
    await ui.done;
});

it('never retries an unknown issue and requires a refresh before another request', async () => {
    const ui = await setup();
    ui.issue.mockRejectedValueOnce(new Error('not-for-display'));
    ui.submit.click();
    await vi.waitFor(() => expect(ui.root.textContent).toContain(t('mcpGrants.invalid')));
    expect(ui.root.textContent).not.toContain('not-for-display');
    ui.submit.click();
    expect(ui.issue).toHaveBeenCalledOnce();
    ui.root.querySelector<HTMLButtonElement>('[data-action=list]')!.click();
    await vi.waitFor(() => expect(ui.submit.disabled).toBe(false));
    expect(ui.list).toHaveBeenCalledTimes(2);
    ui.controller.abort();
    await ui.done;
});

it('keeps revocation available after permission to issue is removed', async () => {
    const ui = await setup(true, [grant]);
    ui.list.mockResolvedValueOnce({grants: [grant], canIssue: false});
    ui.root.querySelector<HTMLButtonElement>('[data-action=list]')!.click();
    await vi.waitFor(() => expect(ui.root.textContent).toContain(t('mcpGrants.disabled')));
    expect(ui.submit.disabled).toBe(true);
    ui.root.querySelector<HTMLButtonElement>('[data-action=revoke]')!.click();
    await vi.waitFor(() => expect(ui.revoke).toHaveBeenCalledOnce());
    expect(ui.issue).not.toHaveBeenCalled();
    ui.controller.abort();
    await ui.done;
});

it('keeps a late credential out of a dismissed dialog', async () => {
    const ui = await setup();
    let finish!: () => void;
    ui.issue.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({grant, token: 'late-token'});
    }));
    ui.submit.click();
    ui.controller.abort();
    await ui.done;
    finish();
    await Promise.resolve();
    expect(ui.root.querySelector<HTMLInputElement>('[data-secret] input')!.value).toBe('');
    expect(ui.root.isConnected).toBe(false);
});

it.each(['mail.read', 'mail.trash.propose', 'mail.delete.propose', 'mail.archive.propose'])('visibly selects mail.list for %s and clears dependent scopes when removed', async scope => {
    const ui = await setup();
    const list = ui.root.querySelector<HTMLInputElement>('[value="mail.list"]')!;
    const item = ui.root.querySelector<HTMLInputElement>(`[value="${scope}"]`)!;
    item.click();
    expect(list.checked).toBe(true);
    expect(ui.root.querySelector('[data-requirements]')?.textContent).toContain(t('mcpGrants.listRequired'));
    list.click();
    expect(item.checked).toBe(false);
    expect(ui.root.querySelector('[data-requirements]')?.hasAttribute('hidden')).toBe(true);
    ui.controller.abort();
    await ui.done;
});

it.each([
    ['session.catalog.read', 'session.archive.propose', 'mcpGrants.catalogRequired'],
    ['swarm.read', 'swarm.archive.propose', 'mcpGrants.swarmRequired'],
] as const)('requires %s for %s without granting unrelated access', async (base, proposal, hint) => {
    const ui = await setup();
    const field = (scope: string) => ui.root.querySelector<HTMLInputElement>(`[value="${scope}"]`)!;
    field('session.read').click();
    field(proposal).click();
    expect(field(base).checked).toBe(true);
    expect(ui.root.querySelector('[data-requirements]')?.textContent).toContain(t(hint));
    field(base).click();
    expect(field(proposal).checked).toBe(false);
    expect(ui.root.querySelector('[data-requirements]')?.hasAttribute('hidden')).toBe(true);
    field(proposal).click();
    ui.issue.mockResolvedValueOnce({grant: {...grant, scopes: [base, proposal]}, token: 'once'});
    ui.submit.click();
    expect(ui.issue).toHaveBeenCalledWith(expect.objectContaining({scopes: expect.arrayContaining([base, proposal])}), expect.any(AbortSignal));
    await vi.waitFor(() => expect(ui.root.querySelector<HTMLInputElement>('[data-secret] input')!.value).toBe('once'));
    ui.controller.abort();
    await ui.done;
});

it('keeps mail, session and swarm prerequisites independent and rechecks them on submission', async () => {
    const ui = await setup();
    const field = (scope: string) => ui.root.querySelector<HTMLInputElement>(`[value="${scope}"]`)!;
    for (const scope of ['mail.archive.propose', 'session.archive.propose', 'swarm.archive.propose']) field(scope).click();
    field('mail.list').click();
    expect(field('mail.archive.propose').checked).toBe(false);
    expect(field('session.archive.propose').checked).toBe(true);
    expect(field('swarm.archive.propose').checked).toBe(true);
    field('session.catalog.read').checked = false;
    ui.submit.click();
    expect(ui.issue).not.toHaveBeenCalled();
    ui.controller.abort();
    await ui.done;
});

it('requires an explicit source for analysis and does not silently add mail access for file analysis', async () => {
    const ui = await setup();
    const select = (scope: string) => ui.root.querySelector<HTMLInputElement>(`[value="${scope}"]`)!;
    select('analysis.run').click();
    expect(ui.submit.disabled).toBe(true);
    expect(ui.root.textContent).toContain(t('mcpGrants.sourceRequired'));
    expect(select('mail.read').checked).toBe(false);
    expect(select('files.read').checked).toBe(false);
    select('mail.read').click();
    expect(ui.submit.disabled).toBe(false);
    select('mail.list').click();
    expect(ui.submit.disabled).toBe(true);
    select('files.read').click();
    expect(ui.submit.disabled).toBe(false);
    ui.issue.mockResolvedValueOnce({grant: {...grant, scopes: ['session.read','analysis.run','files.read']}, token: 'one-time-value'});
    ui.submit.click();
    expect(ui.issue).toHaveBeenCalledWith(expect.objectContaining({scopes: ['session.read','analysis.run','files.read']}), expect.any(AbortSignal));
    ui.controller.abort();
    await ui.done;
});

it('binds only the displayed grant and clears the separate proxy credential',async()=>{
    const ui=await setup(true,[grant]);
    ui.root.querySelector<HTMLInputElement>('[name=project]')!.value='project';
    ui.root.querySelector<HTMLButtonElement>('[data-action=bindProxy]')!.click();
    await vi.waitFor(()=>expect(ui.root.textContent).toContain('https://example.test/api/mcp'));
    expect(ui.bindProxy).toHaveBeenCalledWith(expect.objectContaining({grantId:grant.id,projectId:'project'}),expect.anything());
    const secret=ui.root.querySelector<HTMLInputElement>('[data-secret] input')!;
    expect(secret.value.startsWith('nmp_')).toBe(true);
    ui.controller.abort();
    expect(secret.value).toBe('');
});

it('approves only the reviewed disclosure digest, without making a second credential',async()=>{
    const release={id:'r',tool:'fs_read',digest:'d'.repeat(64),resource:'<img>',bytes:32,expiresAt:grant.expiresAt};
    const ui=await setup(true,[{...grant,paired:true,releases:[release]}]);
    expect(ui.root.querySelector('img, [data-action=bindProxy]')).toBeNull();
    ui.root.querySelector<HTMLButtonElement>('[data-action=release]')!.click();
    await vi.waitFor(()=>expect(ui.root.querySelector('[data-action=release]')).toBeNull());
    expect(ui.release).toHaveBeenCalledWith(expect.objectContaining({grantId:grant.id,id:'r',digest:release.digest}),expect.anything());
    expect(ui.issue).not.toHaveBeenCalled();
    ui.controller.abort();
});
