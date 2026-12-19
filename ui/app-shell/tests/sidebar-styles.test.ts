// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common/navigation';

let dispose: (() => void) | undefined;
afterEach(() => {
    dispose?.(); document.body.replaceChildren(); vi.unstubAllGlobals();
    vi.doUnmock('../src/styles/workspace-sidebar.css'); vi.resetModules();
});

async function setup(mobile: boolean, detail: boolean, load = vi.fn(() => ({}))) {
    const media = Object.assign(new EventTarget(), {matches: mobile});
    vi.stubGlobal('matchMedia', (query: string) => query === MOBILE_NAVIGATION_QUERY ? media : undefined);
    vi.doMock('../src/styles/workspace-sidebar.css', load);
    const {setupMobileWorkspaceView} = await import('../src/navigation/mobile-workspace-view');
    const view = document.createElement('section'), layout = document.createElement('div');
    view.className = 'workspace-view active';
    const sidebar = document.createElement('aside'), editor = document.createElement('main');
    layout.append(sidebar, editor); view.append(layout); document.body.append(view);
    dispose = setupMobileWorkspaceView(layout, sidebar, editor, detail);
    await vi.dynamicImportSettled();
    return {layout, sidebar, media, load};
}

it.each([[false, true], [false, false], [true, false]])('requests visible navigation styles on mount (mobile %s, detail %s)', async (mobile, detail) => {
    const {load} = await setup(mobile, detail);
    expect(load).toHaveBeenCalledOnce();
});

it('defers mobile detail styles until the user returns to the list', async () => {
    const {layout, load} = await setup(true, true);
    expect(load).not.toHaveBeenCalled();
    layout.dataset.mobileView = 'list';
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
});

it('loads the newly visible sidebar after switching from mobile detail to a wide viewport', async () => {
    const {media, load} = await setup(true, true);
    expect(load).not.toHaveBeenCalled();
    media.matches = false; media.dispatchEvent(new Event('change'));
    await vi.dynamicImportSettled();
    expect(load).toHaveBeenCalledOnce();
});

it('stops watching the layout after a mobile detail workspace is disposed', async () => {
    const {layout, media, load} = await setup(true, true);
    dispose?.();
    layout.dataset.mobileView = 'list'; media.matches = false; media.dispatchEvent(new Event('change'));
    await vi.dynamicImportSettled();
    expect(load).not.toHaveBeenCalled();
});

it('keeps failed style loads local to the sidebar and offers a retry', async () => {
    const {sidebar} = await setup(false, true, vi.fn(() => {throw new Error('Styles unavailable');}));
    expect(sidebar.querySelector('[role="alert"] > button')).not.toBeNull();
    dispose?.();
    expect(sidebar.querySelector('[role="alert"]')).toBeNull();
});

it('keeps the sidebar in its loading state until the mobile list styles are available', async () => {
    let finish!: () => void;
    const pending = new Promise<{}>(resolve => {finish = () => resolve({});});
    const {layout, sidebar} = await setup(true, true, vi.fn(() => pending));
    expect(sidebar.dataset.loadingStyles).toBeUndefined();
    layout.dataset.mobileView = 'list';
    await vi.waitFor(() => expect(sidebar.dataset.loadingStyles).toBeTruthy());
    finish();
    await vi.waitFor(() => expect(sidebar.dataset.loadingStyles).toBeUndefined());
});
