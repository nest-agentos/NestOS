import {FileIgnoreFilter, createVFSFileDiscoverySource, type FSNode, type IFileSystem} from '@nestos/vfs-core';

type CachedRule = {revision: string; text: string};
const maxRuleSize = 1024 * 1024;
const maxCachedRuleSize = 64 * 1024;
const maxCachedRules = 128;

/** Each hit is backed by a live authorized stat of the rule file. */
export class DirectoryIgnoreCache {
    private readonly rules = new Map<string, CachedRule>();

    async read(fs: IFileSystem, path: string, scope: string | undefined, signal?: AbortSignal): Promise<string | null> {
        const node = await fs.driver.getNode(path, {signal});
        if (node?.type !== 'file') return null;
        if ((node.size ?? 0) > maxRuleSize) throw new Error('Ignore file size limit exceeded');
        const key = scope && node.revision && !node.revision.startsWith('W/') ? JSON.stringify([scope, path]) : undefined;
        if (!key) return fs.driver.readContent(path, {signal, representation: 'bytes', encoding: 'utf-8'});
        const cached = this.rules.get(key);
        if (cached && cached.revision === node.revision) return cached.text;
        let revision: string | undefined;
        const text = await fs.driver.readContent(path, {signal, representation: 'bytes', encoding: 'utf-8',
            onRevision: value => {revision = value;}});
        if (revision && revision === node.revision && text.length <= maxCachedRuleSize) this.remember(key, {revision, text});
        return text;
    }

    private remember(key: string, value: CachedRule): void {
        this.rules.delete(key);
        this.rules.set(key, value);
        if (this.rules.size > maxCachedRules) this.rules.delete(this.rules.keys().next().value!);
    }
}

export class DirectoryVisibility {
    private readonly reads = new Map<string, Promise<string | null>>();
    private readonly source: ReturnType<typeof createVFSFileDiscoverySource>;
    private readonly filter: FileIgnoreFilter;

    constructor(fs: IFileSystem, path: string, cache: DirectoryIgnoreCache, scope?: string, signal?: AbortSignal) {
        this.source = createVFSFileDiscoverySource(fs, {signal});
        this.source.readIgnoreFile = at => {
            let pending = this.reads.get(at);
            if (!pending) {
                pending = cache.read(fs, at, scope, signal);
                this.reads.set(at, pending);
                // Speculative rules in ignored descendants need not be consumed by the filter.
                void pending.catch(() => {});
            }
            return pending;
        };
        this.filter = new FileIgnoreFilter(this.source, signal, {files: ['.gitignore'], defaults: []});
        this.prefetch(path, this.source.rootFor(path));
    }

    async visible(nodes: FSNode[]): Promise<FSNode[]> {
        for (const node of nodes) {
            const root = this.source.rootFor(node.path);
            if (node.type !== 'directory' || node.path !== root) this.prefetch(parent(node.path), root);
        }
        const flags = await Promise.all(nodes.map(node => this.filter.accepts(node.path, node.type === 'directory')));
        return nodes.filter((_, index) => flags[index]);
    }

    async settle(): Promise<void> {
        await Promise.allSettled(this.reads.values());
    }

    private prefetch(path: string, root: string): void {
        for (let directory = path; directory === root || directory.startsWith(root === '/' ? '/' : root + '/'); directory = parent(directory)) {
            void this.source.readIgnoreFile(`${directory === '/' ? '' : directory}/.gitignore`);
            if (directory === root) break;
        }
    }
}

function parent(path: string): string {
    return path.slice(0, path.lastIndexOf('/')) || '/';
}
