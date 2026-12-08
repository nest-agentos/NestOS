import {createFileSystemView, FSError, normalizeVirtualPath, type IFileSystem, type IVFSManager} from '@nestos/vfs-core';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import type {ViewScope} from './view-scope';

type Visibility = NonNullable<LocalApplicationServices['managedAgentVisibility']>;
type Agents = LocalApplicationServices['agentService'];
const snapshots = new Set(['findAgent', 'getAgentResourceId']);
const lookups = new Set(['getAgentConfig', 'getAgentRevision']);
const actions = new Set(['getAgentPublicationStatus', 'getAgentPublicationReceipt', 'publishAgent', 'saveAgent', 'deleteAgent']);
const workspaces = ['/home/admin', '/home/admin/agents'];

export function managedAgentConfiguration(agents: Agents, policy: Visibility): Agents {
    return new Proxy(agents, {get(target, key) {
        const method = Reflect.get(target, key, target);
        if (typeof key !== 'string' || typeof method !== 'function') return method;
        if (snapshots.has(key)) return (id: string) => policy.includes(id) ? method.call(target, id) : undefined;
        if (lookups.has(key) || actions.has(key)) return async (argument: string | {id?: string; agentId?: string}, ...args: unknown[]) => {
            await policy.refresh();
            const id = typeof argument === 'string' ? argument : argument?.agentId ?? argument?.id;
            if (id && !policy.includes(id)) {
                if (lookups.has(key)) return null;
                throw new FSError('ENOENT', 'Agent is outside the configuration directory');
            }
            return method.call(target, argument, ...args);
        };
        return method.bind(target);
    }});
}

export function managedAgentFiles(vfs: IVFSManager, policy: Visibility, scope: ViewScope): IVFSManager {
    const views = new WeakMap<IFileSystem, Promise<IFileSystem>>();
    const open: IVFSManager['openFileSystem'] = async path => {
        const root = normalizeVirtualPath(path);
        if (!workspaces.includes(root) && !root.startsWith(workspaces[1] + '/')) return vfs.openFileSystem(path);
        await policy.refresh();
        if (!policy.includesPath(root)) throw new FSError('ENOENT', 'Agent is outside the configuration directory');
        const source = await vfs.openFileSystem(path), current = views.get(source);
        if (current) return current;
        const view = scope.own(createFileSystemView({viewId: 'agent-directory:' + root, mounts: [{mountId: 'catalog', at: '/', fs: source,
            access: source.capabilities.readonly ? 'ro' : 'rw'}], allowsPath: relative => policy.includesPath(normalizeVirtualPath(root + relative))}));
        views.set(source, view);
        return view;
    };
    return new Proxy(vfs, {get(target, key) {
        if (key === 'openFileSystem') return open;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    }});
}
