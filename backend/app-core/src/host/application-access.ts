import {workspaceRoot} from '@nestos/app-contracts';
import {filterConfigurationEntries, privateConfigurationFiles} from './configuration-access';
import {authorizeManagementSessionRead, protectManagementRepository} from '../superadmin/session-access';
import { FSError, normalizeVirtualPath, type IFileSystem } from '@nestos/vfs-core';
import type { ApplicationClient, FileSystemsPort } from '@nestos/app-contracts/services';

/** Managed state is writable through application commands; UI preferences remain files. */
export function restrictApplicationFiles(client: ApplicationClient, roots: readonly string[], configurationReadonly = false, userId?: string): ApplicationClient {
    const resolveRoot = (path: string) => applicationRoot(path, roots, userId);
    const vfs = viewVfs(client.services.vfs, resolveRoot, configurationReadonly);
    const sessionRepository = protectManagementRepository(client.services.sessionRepository, client.backend.superadmin);
    const sessionManager = guardHistoryRefresh(client);
    return { services: { ...client.services, vfs, sessionRepository, sessionManager }, backend: { ...client.backend,
        calendarView: async () => {resolveRoot(workspaceRoot('calendar')); return client.backend.calendarView();},
        mailView: async () => {resolveRoot(workspaceRoot('emails')); return client.backend.mailView();},
        navigationView: async options => {
            const root = resolveRoot(options.root);
            const view = await client.backend.navigationView({...options, root});
            const directory = configurationReadonly && root === '/etc'
                ? {...view.directory, nodes: filterConfigurationEntries(view.directory.nodes)} : view.directory;
            return { ...view, directory, files: { ...view.files, fs: exposeFiles(view.files.fs, root, configurationReadonly) } };
        },
        warmNavigation: async targets => {
            if (!Array.isArray(targets) || targets.length > 2) throw new FSError('EINVAL', 'Too many navigation roots');
            await client.backend.warmNavigation(targets.map(resolveRoot));
        },
        settings: async sources => {
            for (const source of sources) if (source.workspace !== undefined && !roots.includes('/home/admin/' + source.workspace))
                throw new FSError('EACCES', 'Settings workspace is not an application workspace');
            const settings = await client.backend.settings(sources);
            return new Proxy(settings, { get(target, key) {
                if (key === 'vfs') return vfs;
                if (key === 'openWorkspace') return async (name: string) => {
                    const fs = await target.openWorkspace(name), source = sources.find(source => source.name === name);
                    return source?.workspace ? protectFiles(fs, '/home/admin/' + source.workspace) : fs;
                };
                if (key === 'readPreference' && configurationReadonly) return (path: string) =>
                    privateConfigurationFiles(target.configFiles).driver.readContent(path, {encoding: 'utf-8'});
                if (key === 'writePreference') return (path: string, content: string) => {
                    if (!normalizeVirtualPath(path).startsWith('/ui/')) throw new FSError('EACCES', 'Unknown UI preference');
                    return target.writePreference(path, content);
                };
                if (key === 'configFiles') return target.configFiles ? exposeFiles(target.configFiles, '/etc', configurationReadonly) : undefined;
                const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
            } });
        },
    } };
}
function guardHistoryRefresh(client: ApplicationClient): ApplicationClient['services']['sessionManager'] {
    const manager = client.services.sessionManager;
    if (!manager.refreshHistory) return manager;
    return new Proxy(manager, {get(target, key) {
        if (key === 'refreshHistory') return async (id: string, branch: string) => {
            await authorizeManagementSessionRead(client.services.sessionRepository, client.backend.superadmin, id);
            await target.refreshHistory!(id, branch);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    }});
}
function viewVfs(vfs: FileSystemsPort, resolveRoot: (path: string) => string, configurationReadonly: boolean): FileSystemsPort {
    const devices = { list: () => vfs.devices.list(), isFrozen: () => true, get: (id: string) => {
        const driver = vfs.devices.get(id);
        return { handlerId: driver.handlerId, description: driver.description, writable: driver.writable, streamable: driver.streamable, sessionable: driver.sessionable };
    } };
    return new Proxy(vfs, { get(target, key) {
        if (key === 'devices') return devices;
        if (key === 'openFileSystem') return async (path: string) => {
            const root = resolveRoot(path);
            return exposeFiles(await target.openFileSystem(root), root, configurationReadonly);
        };
        const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
}
function applicationRoot(path: string, roots: readonly string[], userId?: string): string {
    if (typeof path === 'string' && path === normalizeVirtualPath(path)) {
        const home = userId && '/home/' + userId;
        const root = home && (path === home || path.startsWith(home + '/')) ? '/home/admin' + path.slice(home.length) : path;
        if (roots.includes(root)) return root;
    }
    throw new FSError('EACCES', 'Filesystem root is not an application workspace');
}
const guardedFiles = new WeakMap<IFileSystem, IFileSystem>();
function protectFiles(fs: IFileSystem, root: string): IFileSystem {
    if (!['/etc', '/home/admin', '/home/admin/chats'].includes(root)) return fs;
    const cached = guardedFiles.get(fs); if (cached) return cached;
    const driver = protectOperations(fs.driver, root);
    const extensions = new WeakMap<object, object>();
    const meta = new Proxy(fs.meta, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (!value || typeof value !== 'object') return value;
        if (!extensions.has(value)) extensions.set(value, protectOperations(value, root));
        return extensions.get(value);
    } });
    const view = new Proxy(fs, { get(target, key) {
        if (key === 'driver') return driver;
        if (key === 'meta') return meta;
        const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    guardedFiles.set(fs, view); return view;
}
function protectOperations<T extends object>(operations: T, root: string): T {
    const reads = new Set(['getNode', 'getNodes', 'getNodeType', 'getChildren', 'getChildrenPage', 'readDirectoryWindow', 'readContent',
        'exists', 'walkTree', 'search', 'getStats', 'readlink', 'on', 'onAny',
        'getAsset', 'getAssetDirPath', 'listAssets', 'hasAssetDir', 'getAllTags', 'listTagEntries', 'walkByTag',
        'getEntry', 'getEntries', 'getEntriesMany', 'hasEntry', 'walkEntries', 'queryEntries', 'walkIncoming', 'walkOutgoing', 'hasRef', 'watch']);
    return new Proxy(operations, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (reads.has(String(key))) return value.bind(target);
        return (...args: any[]) => {
            const paths = key === 'createFile' || key === 'createDirectory' ? [(args[0]?.parentPath ?? '/') + '/' + args[0]?.name] : Array.isArray(args[0]) ? args[0] : [args[0]];
            if (['move', 'copy', 'hardlink', 'symlink'].includes(String(key))) paths.push(args[1]);
            if (root !== '/etc' || !paths.every((path: unknown) => typeof path === 'string' && (normalizeVirtualPath(path) === '/ui' || normalizeVirtualPath(path).startsWith('/ui/'))))
                throw new FSError('EACCES', 'Managed state requires an application command');
            return value.apply(target, args);
        };
    } });
}

function exposeFiles(fs: IFileSystem, root: string, configurationReadonly: boolean): IFileSystem {
    const files = protectFiles(fs, root);
    return configurationReadonly && root === '/etc' ? privateConfigurationFiles(files) : files;
}
