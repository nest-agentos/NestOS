import { checkOperation, createFile, type IFileSystem, type ReadOptions } from '@nestos/vfs-core';
import type { HostedFileMetadata, NavigationDirectory } from '@nestos/app-contracts/services';

type Directory = NavigationDirectory & { path: string };
type Options = ReadOptions & { includeHidden?: boolean; fields?: string };
interface Seed { revision: number; stale?: boolean; value: unknown; validator?: string }
const reads = ['getNode', 'getNodeType', 'getChildren', 'readContent'];

/** Consume prepared reads once. Events, conditional reads and later reads use the live port. */
export function directorySnapshot(files: IFileSystem, initial?: HostedFileMetadata) {
    const available = new Map<string, Seed>();
    if (initial?.node) seedFile(available, initial);
    let generation = 0;
    const invalidate = () => {available.clear(); generation++;};
    const driver = new Proxy(files.driver, { get(target, key) {
        const observer = observeSnapshot(target, key, invalidate); if (observer) return observer;
        if (reads.includes(String(key))) return seededRead(files, key, available);
        const method = Reflect.get(target, key, target); return typeof method === 'function' ? method.bind(target) : method;
    } });
    const view: IFileSystem = new Proxy(files, { get(target, key) {
        const observer = observeSnapshot(target, key, invalidate); if (observer) return observer;
        if (key === 'driver') return driver;
        if (key === 'openFile') return (path: string) => createFile(view, path);
        const method = Reflect.get(target, key, target); return typeof method === 'function' ? method.bind(target) : method;
    } });
    return { files: view, get generation() {return generation;}, seed(directories: Directory[]) {
        available.clear();
        for (const directory of directories) seedDirectory(available, directory);
    } };
}
function seedFile(available: Map<string, Seed>, initial: HostedFileMetadata): void {
    const {node, revision, initialText} = initial;
    if (!node) return;
    available.set('getNode:' + node.path, {revision, value: node});
    if (!initialText) return;
    delete initial.initialText;
    if (node.type !== 'file' || initialText.path !== node.path || !initialText.revision) return;
    const bytes = new TextEncoder().encode(initialText.text);
    if (bytes.byteLength === node.size)
        available.set('readContent:' + node.path, {revision, value: bytes.buffer, validator: initialText.revision});
}
function seedDirectory(available: Map<string, Seed>, directory: Directory): void {
    const { path, node, nodes, revision, stale, ignore } = directory;
    const add = (method: string, at: string, value: unknown) => available.set(`${method}:${at}`, { revision, stale, value });
    add('getChildren', path, nodes); add('getNode', path, node); add('getNodeType', path, node ? { type: node.type } : null);
    for (const child of nodes) {
        add('getNode', child.path, child); add('getNodeType', child.path, {type: child.type});
    }
    if (!ignore) return;
    const at = `${path === '/' ? '' : path}/.gitignore`;
    add('getNode', at, ignore.node); add('getNodeType', at, ignore.node ? { type: ignore.node.type } : null);
    if (ignore.content !== undefined) add('readContent', at, ignore.content);
}

function observeSnapshot(target: object, key: PropertyKey, invalidate: () => void) {
    const method = Reflect.get(target, key, target);
    if (!['on', 'onAny'].includes(String(key)) || typeof method !== 'function') return undefined;
    return (...args: unknown[]) => {
        const listener = args.pop() as (...values: unknown[]) => void;
        return method.call(target, ...args, (...values: unknown[]) => { invalidate(); return listener(...values); });
    };
}
function editorRead(options?: Options): boolean {
    return options?.encoding === 'binary' && !!options.onRevision && options.ifRevision === undefined
        && options.offset === undefined && options.length === undefined && options.representation === undefined;
}
function plainRead(options?: Options): boolean {
    return !options?.includeHidden && !options?.fields && !options?.onRevision && options?.encoding !== 'binary'
        && options?.ifRevision === undefined && options?.offset === undefined && options?.length === undefined;
}
function seededRead(files: IFileSystem, key: PropertyKey, available: Map<string, Seed>) {
    const target = files.driver, method = Reflect.get(target, key, target);
    return async (path: string, options?: Options) => {
        checkOperation(options);
        const id = `${String(key)}:${path}`, initial = available.get(id);
        if (initial?.validator) {
            available.delete(id);
            if (files.revision === initial.revision && editorRead(options)) {
                await options?.onRevision?.(initial.validator);
                return initial.value;
            }
            return method.call(target, path, options);
        }
        if (initial && !initial.stale && files.revision === initial.revision && plainRead(options)) {
            available.delete(id); return structuredClone(initial.value);
        }
        if (!method && key === 'getNodeType') { const node = await target.getNode(path, options); return node ? { type: node.type } : null; }
        return method.call(target, path, options);
    };
}
