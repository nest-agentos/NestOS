// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import type {CellsIdentityManagement, UserVmmCommand} from '@nestos/app-contracts/user-permissions';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';

let editor: UserManagementEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren();});

it('saves one verified shared-account assignment and uses the returned revision on the next edit', async () => {
    const service: CellsIdentityManagement = {
        overview: vi.fn(async () => ({
            account: {id: 'admin', home: '/home/admin', canConfigureCellsMounts: true},
            nodes: [], users: ['alice', 'bob'],
            connections: [{id: 'bridge', name: 'Node connection', serverId: 'node', principalId: 'svc'}],
        })),
        replace: vi.fn(async change => ({
            ...change, revision: change.expectedRevision + 1, users: change.users.map(user => ({
                ...user, principalId: 'svc', authorizationRevision: 'a'.repeat(64),
            })),
        })),
    };
    const container = await open(service);
    select(container, 'mode', 'shared');
    select(container, 'shared', 'bridge');
    container.querySelector<HTMLInputElement>('input[value="alice"]')!.checked = true;
    submit(container);
    await vi.waitFor(() => expect(container.textContent).toContain(t('userPermissions.saved')));
    expect(service.replace).toHaveBeenCalledWith({serverId: 'node', expectedRevision: 0, mode: 'shared',
        users: [{userId: 'alice', connectionId: 'bridge'}]});
    container.querySelector<HTMLInputElement>('input[value="bob"]')!.checked = true;
    submit(container);
    await vi.waitFor(() => expect(service.replace).toHaveBeenLastCalledWith({
        serverId: 'node', expectedRevision: 1, mode: 'shared', users: [
            {userId: 'alice', connectionId: 'bridge'}, {userId: 'bob', connectionId: 'bridge'},
        ],
    }));
    expect(service.overview).toHaveBeenCalledOnce();
});

it('renders the authenticated home and the current user mappings without editing controls', async () => {
    const container = await open({
        overview: async () => ({
            account: {id: 'alice', home: '/home/alice', canConfigureCellsMounts: false},
            nodes: [{serverId: 'node', mode: 'shared', revision: 1,
                users: [{userId: 'alice', principalId: 'svc', authorizationRevision: 'a'.repeat(64)}]}],
        }),
        replace: vi.fn(),
    });
    expect(container.textContent).toContain('alice → svc');
    expect(container.querySelector('form')).toBeNull();
});

async function open(service: CellsIdentityManagement) {
    const container = document.createElement('div'); document.body.append(container);
    editor = new UserManagementEditor(container, service, {} as never, 'cells');
    await editor.render();
    return container;
}
function select(container: HTMLElement, name: string, value: string) {
    const field = container.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
    field.value = value; field.dispatchEvent(new Event('change', {bubbles: true}));
}
function submit(container: HTMLElement) {
    container.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
}

it('loads registered project names on demand and assigns the selected project for the selected user', async () => {
    const service: CellsIdentityManagement = {
        overview: async () => ({
            account: {id: 'admin', home: '/home/admin', canConfigureCellsMounts: true}, users: ['alice'],
            nodes: [{serverId: 'node', mode: 'shared', revision: 1, users: [
                {userId: 'alice', connectionId: 'shared', principalId: 'svc', authorizationRevision: 'a'.repeat(64)},
            ]}],
            connections: [{id: 'shared', name: 'Shared', serverId: 'node', principalId: 'svc'}],
        }),
        replace: vi.fn(),
        listProjects: vi.fn(async () => [{id: 'remote-project', name: 'Docs', access: 'rw'}]),
        changeProject: vi.fn(async change => ({...change})),
    };
    const container = await open(service);
    expect(service.listProjects).not.toHaveBeenCalled();
    const form = container.querySelector<HTMLFormElement>('[data-cells-project-access]')!;
    form.querySelector<HTMLButtonElement>('[data-load-cells-projects]')!.click();
    await vi.waitFor(() => expect(form.querySelector('select[name="remote"]')?.textContent).toContain('Docs'));
    select(form, 'remote', 'remote-project');
    select(form, 'access', 'rw');
    form.dispatchEvent(new Event('submit', {cancelable: true}));
    await vi.waitFor(() => expect(service.changeProject).toHaveBeenCalledWith({
        userId: 'alice', projectId: 'docs', serverId: 'node', serverProjectId: 'remote-project', access: 'rw',
    }));
    expect(service.listProjects).toHaveBeenCalledTimes(1);
});

it('loads VMMs on demand and confirms the selected root version before submitting', async () => {
    const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
    const vmms: NonNullable<CellsIdentityManagement['vmms']> = {
        overview: vi.fn(async () => ({
            images:[{version:'stable', latest:false}, {version:'next', latest:true}],
            machines:[{userId:'alice', vmId:'cell-alice', state:'running', revision:'f'.repeat(64),
                rootSizeBytes:2*1024**3, imageVersion:'stable', rollbackId:null, canCreate:true}],
        })),
        change: vi.fn(async (command: UserVmmCommand) => ({...command, state:'queued'})),
        status: vi.fn(),
    };
    try {
        const root = await open({overview: async () => ({
            account:{id:'admin', home:'/home/admin', canConfigureCellsMounts:true}, nodes:[],
        }), replace:vi.fn(), vmms});
        expect(vmms.overview).not.toHaveBeenCalled();
        [...root.querySelectorAll<HTMLButtonElement>('[role=tab]')]
            .find(button => button.textContent === t('userManagement.vmm.tab'))!.click();
        const upgrade = '[data-vmm-user="alice"] [data-action="upgrade"]';
        await vi.waitFor(() => expect(root.querySelector(upgrade)).toBeTruthy());
        root.querySelector<HTMLButtonElement>(upgrade)!.click();
        expect(vmms.change).not.toHaveBeenCalled();
        confirm.mockReturnValue(true);
        root.querySelector<HTMLButtonElement>(upgrade)!.click();
        await vi.waitFor(() => expect(vmms.change).toHaveBeenCalledExactlyOnceWith({
            action:'upgrade', userId:'alice', imageVersion:'next', revision:'f'.repeat(64), operationId:expect.any(String),
        }));
    } finally {confirm.mockRestore();}
});
