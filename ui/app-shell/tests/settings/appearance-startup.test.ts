// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {settingsWorkspace} from '../../src/configuration/settings-access';
import {initialReadRequest} from '../../src/lifecycle/startup-read';

const request = initialReadRequest({slug: 'settings'});
const prepared = {request, documents: {value: {theme: {mode: 'dark'}, 'reading-background': {palette: 'sepia'}}}};
function fixture(initialRead: Parameters<typeof settingsWorkspace>[0]['initialRead'], current = () => true) {
    const readPreference = vi.fn(async (path: string) => path.includes('reading') ? '{"palette":"night"}' : '{"mode":"light"}');
    const service = {readPreference, writePreference: vi.fn(async () => {}), onChange: vi.fn(), dispose: vi.fn(async () => {})};
    const settings = vi.fn(async () => service);
    const workspace = settingsWorkspace({services: {projects: {}}, backend: {settings}, ui: {},
        get initialRead() {return current() ? initialRead : undefined;}} as never,
        () => [], {} as never, false);
    const root = document.createElement('main');
    const active = () => root.querySelector<HTMLElement>('.st-appearance__option--active')?.dataset.mode;
    const reading = () => root.querySelector<HTMLInputElement>('input:checked')?.value;
    const open = (id = 'appearance') => workspace.factory(root, {target: {kind: 'configuration', id}} as never);
    return {workspace, root, settings, service, active, reading, open};
}

it('renders the prepared preferences once and opens the authorized service on the first edit', async ({onTestFinished}) => {
    const f = fixture(prepared), editor = await f.open();
    document.body.append(f.root);
    onTestFinished(() => f.root.remove());
    expect([f.active(), f.reading()]).toEqual(['dark', 'sepia']);
    expect(f.settings).not.toHaveBeenCalled();
    f.root.querySelector<HTMLInputElement>('input[value=night]')!.click();
    await vi.waitFor(() => expect(f.service.writePreference).toHaveBeenCalledWith('/ui/reading-background.json', '{"palette":"night"}'));
    expect(f.service.readPreference).not.toHaveBeenCalled();
    await editor.destroy();
    const reopened = await f.open();
    expect([f.active(), f.reading()]).toEqual(['light', 'night']);
    expect(f.settings).toHaveBeenCalledOnce();
    expect(f.service.readPreference).toHaveBeenCalledTimes(2);
    expect(f.service.onChange).not.toHaveBeenCalled();
    await reopened.destroy();
    await f.workspace.close();
    expect(f.service.dispose).toHaveBeenCalledOnce();
});

it('keeps the current theme when authorization fails and publishes changes only after a successful retry', async () => {
    const f = fixture(prepared), editor = await f.open();
    f.settings.mockRejectedValueOnce(Object.assign(new Error('denied'), {code: 'EACCES'}));
    const light = f.root.querySelector<HTMLButtonElement>('[data-mode=light]')!;
    const changed = vi.fn();
    window.addEventListener('app:theme-change', changed);
    try {
        light.click();
        await vi.waitFor(() => expect(f.root.querySelector('.st-appearance__theme-error')?.textContent).toContain('EACCES'));
        expect(f.active()).toBe('dark');
        expect(changed).not.toHaveBeenCalled();
        light.click();
        await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
        expect(f.active()).toBe('light');
        expect(f.service.writePreference).toHaveBeenCalledWith('/ui/theme.json', JSON.stringify({mode: 'light'}, null, 2));
    } finally {
        window.removeEventListener('app:theme-change', changed);
        await editor.destroy();
        await f.workspace.close();
    }
});

it('discards the appearance snapshot when another editor is opened first', async () => {
    const f = fixture(prepared);
    await (await f.open('unknown')).destroy();
    const editor = await f.open();
    expect([f.active(), f.reading()]).toEqual(['light', 'night']);
    expect(f.service.readPreference).toHaveBeenCalledTimes(2);
    await editor.destroy();
    await f.workspace.close();
});

it('checks route ownership when a list-only settings workspace eventually opens an editor', async () => {
    let current = true;
    const f = fixture(prepared, () => current);
    f.workspace.files();
    current = false;
    const editor = await f.open();
    expect([f.active(), f.reading()]).toEqual(['light', 'night']);
    await editor.destroy();
    await f.workspace.close();
});

it.each([
    {request, documents: {code: 'EIO'}},
    {request: {documents: ['theme']}, documents: prepared.documents},
])('falls back to the preference port on incomplete reads', async initialRead => {
    const f = fixture(initialRead), editor = await f.open();
    expect([f.active(), f.reading()]).toEqual(['light', 'night']);
    expect(f.service.readPreference).toHaveBeenCalledTimes(2);
    await editor.destroy();
    await f.workspace.close();
});

it('renders the existing defaults for missing or invalid documents without opening settings', async () => {
    const f = fixture({request, documents: {value: {theme: {mode: 'bad'}}}}), editor = await f.open();
    expect([f.active(), f.reading()]).toEqual(['system', 'theme']);
    expect(f.settings).not.toHaveBeenCalled();
    await editor.destroy();
    await f.workspace.close();
});
