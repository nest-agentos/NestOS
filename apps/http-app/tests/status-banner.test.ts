// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { t } from '@nestos/common';
import { installHttpStatus } from '../src/client/status-banner';

let dispose: (() => void) | undefined;
afterEach(() => {
    dispose?.(); document.body.replaceChildren(); sessionStorage.clear(); vi.restoreAllMocks();
    document.querySelector('meta[name="nestos-http-release"]')?.remove();
});

it.each([true, false])('recovers the view and shows a reload action only when the release changed (%s)', async changed => {
    const meta = document.createElement('meta');
    meta.name = 'nestos-http-release';
    meta.content = '20261206T044931-f334daca';
    document.head.append(meta);
    const fetcher = vi.fn(async () => Response.json({ready: true, version: changed ? '20261206T052000-bf2a8728' : meta.content}));
    const release = {changed: false}, reload = vi.fn();
    const draft = document.createElement('textarea');
    draft.value = 'Unsent draft';
    document.body.append(draft);
    const recover = vi.fn(async () => {
        dispose?.();
        dispose = installHttpStatus({fetcher, reload, release});
    });
    dispose = installHttpStatus({fetcher, reload, release, recover});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(fetcher).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(draft.value).toBe('Unsent draft');
    const notice = document.querySelector<HTMLElement>('.http-status')!;
    expect(notice.hidden).toBe(!changed);
    if (!changed) return;
    expect(notice.textContent).toContain(t('httpApp.releaseChanged'));
    notice.querySelector('button')!.click();
    expect(reload).toHaveBeenCalledOnce();
});

it('retains programmatically inserted drafts when an expired view has no content recovery handler', async () => {
    const fetcher = vi.fn(async () => Response.json({ready: true})), reload = vi.fn();
    dispose = installHttpStatus({fetcher, reload});
    const draft = document.createElement('textarea'); document.body.append(draft);
    draft.value = 'Flow output inserted without an input event';
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    await vi.waitFor(() => expect(document.querySelector('.http-status')?.textContent)
        .toContain(t('httpApp.viewExpiredReady')));
    expect(reload).not.toHaveBeenCalled(); expect(draft.value).toBe('Flow output inserted without an input event');
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(false);
    document.querySelector<HTMLButtonElement>('.http-status button')!.click(); expect(reload).toHaveBeenCalledOnce();
});

it('preserves the original dynamic import rejection and keeps the module error after a late health response', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => {finish = resolve;}));
    const reload = vi.fn(), recover = vi.fn(), draft = document.createElement('textarea');
    draft.value = 'Unsent draft'; document.body.append(draft);
    dispose = installHttpStatus({fetcher, reload, recover});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    const failure = new Event('vite:preloadError', {cancelable: true});
    expect(window.dispatchEvent(failure)).toBe(true);
    expect(failure.defaultPrevented).toBe(false);
    finish(Response.json({ready: true}));
    await Promise.resolve();
    expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.updated'));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
    expect(draft.value).toBe('Unsent draft');
    document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    expect(reload).toHaveBeenCalledOnce();
});

it('does not start a health probe on a module load error', () => {
    const fetcher = vi.fn();
    dispose = installHttpStatus({fetcher});
    window.dispatchEvent(new Event('vite:preloadError', {cancelable: true}));
    expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.updated'));
    expect(fetcher).not.toHaveBeenCalled();
});

it('shows update failures without probing or automatically reloading an unsent draft', async () => {
    const fetcher = vi.fn(), reload = vi.fn(), draft = document.createElement('textarea');
    draft.value = 'Unsent input'; document.body.append(draft);
    dispose = installHttpStatus({ fetcher, reload });
    window.dispatchEvent(new Event('nestos:http-view-error'));
    await Promise.resolve();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(t('httpApp.viewError'));
    expect(document.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(false);
    expect(fetcher).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled(); expect(draft.value).toBe('Unsent input');
    document.querySelector<HTMLButtonElement>('.http-status button')!.click(); expect(reload).toHaveBeenCalledOnce();
});

it('continues to recover a real disconnection while retaining edited input', async () => {
    const fetcher = vi.fn(async () => Response.json({ ready: true })), reload = vi.fn();
    dispose = installHttpStatus({ fetcher, reload });
    document.dispatchEvent(new Event('input'));
    window.dispatchEvent(new Event('nestos:http-disconnected'));
    await vi.waitFor(() => expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.viewExpiredReady')));
    expect(fetcher).toHaveBeenCalledOnce(); expect(reload).not.toHaveBeenCalled();
});

it('reconnects a short interruption without probing health or reloading the page', () => {
    const fetcher = vi.fn(), reload = vi.fn(), retry = vi.fn();
    window.addEventListener('nestos:http-retry', retry, {once: true});
    dispose = installHttpStatus({fetcher, reload});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'reconnecting'}}));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    expect(retry).toHaveBeenCalledOnce(); expect(fetcher).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('nestos:http-reconnected'));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
});

it('upgrades a reconnecting notice to an expired view while preserving edited input', async () => {
    const fetcher = vi.fn(async () => Response.json({ready: true})), reload = vi.fn();
    dispose = installHttpStatus({fetcher, reload}); document.dispatchEvent(new Event('input'));
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'reconnecting'}}));
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    await vi.waitFor(() => expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.viewExpiredReady')));
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('nestos:http-reconnected'));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(false);
});

it('does not hide a view update error on a late reconnect or health response', async () => {
    let complete!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => {complete = resolve;})), reload = vi.fn();
    dispose = installHttpStatus({fetcher, reload});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    window.dispatchEvent(new Event('nestos:http-view-error'));
    complete(Response.json({ready: true})); await new Promise(resolve => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('nestos:http-reconnected'));
    expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.viewError'));
    expect(reload).not.toHaveBeenCalled();
});

it('automatically rebuilds an expired view after readiness without reloading the document', async () => {
    const reload = vi.fn(), recover = vi.fn(async () => {}), fetcher = vi.fn(async () => Response.json({ready: true}));
    dispose = installHttpStatus({reload, recover, fetcher});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(reload).not.toHaveBeenCalled(); expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
});

it('keeps automatic recovery silent while waiting for the service', async () => {
    vi.useFakeTimers();
    try {
        const recover = vi.fn(async () => {});
        dispose = installHttpStatus({recover, fetcher: async () => Response.json({ready: false})});
        window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
        await vi.advanceTimersByTimeAsync(30000);
        expect(recover).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
    } finally {
        dispose?.(); dispose = undefined; vi.useRealTimers();
    }
});

it('leaves a stateless page usable when the shared view expires', async () => {
    const deferExpired = vi.fn(() => true), fetcher = vi.fn(), recover = vi.fn();
    dispose = installHttpStatus({deferExpired, fetcher, recover});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(deferExpired).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
});

it('waits for the browser tab to become visible before probing and rebuilding an expired view', async () => {
    let hidden = true;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const recover = vi.fn(async () => {}), fetcher = vi.fn(async () => Response.json({ready: true}));
    dispose = installHttpStatus({recover, fetcher});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled(); expect(recover).not.toHaveBeenCalled();
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(fetcher).toHaveBeenCalledOnce();
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
});

it('retains the page on recovery failure and allows an explicit retry', async () => {
    const recover = vi.fn().mockRejectedValueOnce(new Error('Draft conflict')).mockResolvedValueOnce(undefined), reload = vi.fn();
    dispose = installHttpStatus({recover, reload, fetcher: async () => Response.json({ready: true})});
    const input = document.createElement('textarea'); input.value = 'Keep me'; document.body.append(input);
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    await vi.waitFor(() => expect(document.querySelector('.http-status')?.textContent).toContain('Draft conflict'));
    expect(input.value).toBe('Keep me'); expect(reload).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
});

it('offers a reload instead of repeatedly retrying an incompatible capability graph',async()=>{
    const reload=vi.fn(),recover=vi.fn(async()=>{throw Object.assign(Error('Unknown remote method'),{code:'RPC_METHOD_UNSUPPORTED'});});
    dispose=installHttpStatus({fetcher:vi.fn(async()=>Response.json({ready:true})),reload,recover});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected',{detail:{state:'expired'}}));
    await vi.waitFor(()=>expect(document.querySelector('.http-status')?.textContent).toContain(t('httpApp.clientUpdateRequired')));
    expect(reload).not.toHaveBeenCalled();document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    expect(reload).toHaveBeenCalledOnce();expect(recover).toHaveBeenCalledOnce();
});

it('keeps retrying content available for non-protocol capability failures', async () => {
    const reload = vi.fn(), recover = vi.fn().mockRejectedValueOnce(Object.assign(Error('Capability temporarily unavailable'), {code: 'ECAPABILITY'}))
        .mockResolvedValueOnce(undefined);
    dispose = installHttpStatus({reload, recover, fetcher: async () => Response.json({ready: true})});
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    const button = document.querySelector<HTMLButtonElement>('.http-status button')!;
    await vi.waitFor(() => expect(button.textContent).toBe(t('httpApp.retryContent')));
    button.click();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    expect(reload).not.toHaveBeenCalled();
});

it.each(['expired', 'view-error'])('keeps unsaved form input until the user chooses to reload content after %s', async state => {
    const reload = vi.fn(), approveContentReload = vi.fn();
    const recover = vi.fn().mockRejectedValueOnce(Object.assign(new Error(t('httpApp.recoverySettings')),
        {code: 'RECOVERY_SETTINGS_FORM', approveContentReload})).mockResolvedValueOnce(undefined);
    dispose = installHttpStatus({reload, recover, fetcher: async () => Response.json({ready: true})});
    if (state === 'view-error') window.dispatchEvent(new Event('nestos:http-view-error'));
    else window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state}}));
    const button = document.querySelector<HTMLButtonElement>('.http-status button')!;
    await vi.waitFor(() => expect(button.textContent).toBe(t('httpApp.discardAndReloadContent')));
    expect(document.querySelector('.http-status span')?.textContent).toBe(t('httpApp.recoverySettings'));
    expect(approveContentReload).not.toHaveBeenCalled();
    button.click();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
    expect(approveContentReload).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
});

it('shows deferred navigation recovery in the connection banner and approves only on click', async () => {
    const recover = vi.fn(async () => {}), approveContentReload = vi.fn();
    const status = installHttpStatus({recover, deferExpired: () => true});
    dispose = status;
    window.dispatchEvent(new CustomEvent('nestos:http-disconnected', {detail: {state: 'expired'}}));
    status.reportRecoveryFailure(Object.assign(new Error(t('httpApp.recoverySettings')), {
        code: 'RECOVERY_SETTINGS_FORM', approveContentReload,
    }));
    expect(approveContentReload).not.toHaveBeenCalled();
    expect(document.querySelector('.http-status span')?.textContent).toBe(t('httpApp.recoverySettings'));
    document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(approveContentReload).toHaveBeenCalledOnce();
});

it('rebuilds content silently after a terminal update failure when the tab returns to the foreground', async () => {
    let hidden = true;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const recover = vi.fn(async () => {}), reload = vi.fn(), fetcher = vi.fn(async () => Response.json({ready: true}));
    dispose = installHttpStatus({recover, reload, fetcher});
    window.dispatchEvent(new Event('nestos:http-view-error'));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
    expect(recover).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(reload).not.toHaveBeenCalled(); expect(fetcher).toHaveBeenCalledOnce();
});

it('defers recovery after a terminal update failure on an independent page', () => {
    const deferExpired = vi.fn(() => true), fetcher = vi.fn(), recover = vi.fn();
    dispose = installHttpStatus({deferExpired, fetcher, recover});
    window.dispatchEvent(new Event('nestos:http-view-error'));
    expect(deferExpired).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled(); expect(recover).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(true);
});

it('offers content retry if the replacement view also fails during recovery', async () => {
    const recover = vi.fn(async () => {}), fetcher = vi.fn(), reload = vi.fn();
    dispose = installHttpStatus({recover, fetcher, reload, canRecoverUpdate: () => false});
    window.dispatchEvent(new Event('nestos:http-view-error'));
    expect(document.querySelector<HTMLElement>('.http-status')?.hidden).toBe(false);
    expect(fetcher).not.toHaveBeenCalled(); expect(recover).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('.http-status button')!.click();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    expect(reload).not.toHaveBeenCalled();
});
