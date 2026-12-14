// @vitest-environment jsdom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import {ProjectQuickSwitcher} from '../src/projects/project-switcher';
import {pickProjectHarness, rememberHarness} from '../src/projects/project-harness-picker';

const projects = Array.from({length: 120}, (_, index) => ({
    name: 'Design ' + (index % 10), path: '/work/' + index,
    project: {id: 'proj-' + index, directory: '/work/' + index},
})) as ProjectFolder[];
const cell = (project: ProjectFolder) => {
    const index = Math.floor(projects.indexOf(project) / 10);
    return index ? {id: String(index), label: 'London ' + index} : undefined;
};
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[data-project-path]')];
const select = vi.fn(async () => {});
let picker: ProjectQuickSwitcher;
beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {getItem: (key: string) => store.get(key), setItem: (k: string, v: string) => store.set(k, v)});
    vi.stubGlobal('matchMedia', () => ({matches: true}));
    HTMLDialogElement.prototype.showModal = function () {this.open = true;};
    HTMLDialogElement.prototype.close = function () {this.open = false; this.dispatchEvent(new Event('close'));};
    picker = new ProjectQuickSwitcher({cell, select, label: p => p.name, createProject: async () => {},
        isOffline: id => id === 'proj-22'});
    picker.update(projects, '/');
});
afterEach(() => {
    picker.destroy(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.clearAllMocks();
});

it('searches collapsed Cells with multiple terms, disambiguates names and reports offline status', () => {
    picker.open({title: 'Create', projects, select, report: vi.fn()});
    expect(document.querySelectorAll('summary')).toHaveLength(12);
    expect(document.querySelector('summary')?.textContent).toContain('(10)');
    expect(items()).toHaveLength(0);
    document.querySelector<HTMLButtonElement>('.workbench-project-switcher__reveal')!.click();
    const search = document.querySelector('input')!;
    search.value = 'LONDON design proj-22';
    search.dispatchEvent(new Event('input'));
    expect(items()).toHaveLength(1);
    expect(items()[0].textContent).toContain('London 2');
    expect(items()[0].textContent).toContain(t('remote.projectOffline'));
    items()[0].click();
    expect(select).toHaveBeenCalledWith(projects[22]);
});

it('shares pins and recent projects across the project menu and tag actions', async () => {
    picker.open();
    document.querySelector('summary')!.click();
    await vi.waitFor(() => expect(items()).toHaveLength(10));
    document.querySelector<HTMLButtonElement>('.workbench-project-switcher__pin')!.click();
    expect(items()[0].textContent).toContain('proj-0');
    items()[2].click();
    await Promise.resolve();
    picker.open({title: 'Files', projects, select, report: vi.fn()});
    expect(items().map(row => row.querySelector('span')?.textContent)).toEqual(['Design 0', 'Design 1']);
    expect(document.querySelectorAll('details[open]')).toHaveLength(0);
});

const profiles = [{id: 'remote:a', name: 'First'}, {id: 'remote:b', name: 'Second'}];
it('preselects only a still authorized Harness for that project', async () => {
    const open = vi.fn(async () => {}), signal = new AbortController().signal;
    rememberHarness(projects[1].project.id, profiles[1].id);
    const pending = pickProjectHarness(projects[1], profiles, signal, open, vi.fn());
    const select = document.querySelector('select')!;
    expect(select.value).toBe(profiles[1].id);
    select.form!.requestSubmit(); await pending;
    expect(open).toHaveBeenCalledWith(profiles[1].id);
    await pickProjectHarness(projects[1], profiles.slice(0, 1), signal, open, vi.fn());
    expect(open).toHaveBeenLastCalledWith(profiles[0].id);
    expect(document.querySelector('dialog')).toBeNull();
});

it('offers project settings without opening a draft when no Harness can create sessions', async () => {
    const open = vi.fn(), settings = vi.fn();
    const pending = pickProjectHarness(projects[1], [], new AbortController().signal, open, settings);
    expect(document.body.textContent).toContain(t('workbench.projectSwitcher.noHarness'));
    document.querySelector('form')!.requestSubmit();
    await pending;
    expect(settings).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
});
