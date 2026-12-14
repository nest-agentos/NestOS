import {ACTION_ICONS, createModuleLogger, fileTypeIcon, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {FavoritesSection, describeErrorReason, replacePathPrefix, type DirectoryListOptions,
    type FavoriteAction, type FavoriteShortcut, type FileChangeObserver} from '@nestos/vfs-ui';

export type FavoriteDocuments = Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'>;
type Shortcut = {path: string; directory: boolean};
type Change = (items: Shortcut[]) => Shortcut[];
const log = createModuleLogger('file-favorites');

function contains(parent: string, path: string): boolean {
    return path === parent || path.startsWith(parent + '/');
}

function validPath(path: string): boolean {
    return path.startsWith('/') && !/[\\\0]/.test(path) && path.slice(1).split('/').every(part =>
        !!part && part !== '.' && part !== '..' && part !== '.nestos');
}

function shortcuts(value: unknown): Shortcut[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(item => typeof item?.path === 'string' &&
        validPath(item.path) && typeof item.directory === 'boolean')) {
        throw Object.assign(new Error('INVALID_FILE_FAVORITES'), {code: 'INVALID_FILE_FAVORITES'});
    }
    return [...new Map(value.map(({path, directory}) => [path, {path, directory}])).values()];
}

async function trace<T>(stage: string, operationId: string, work: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const fields = () => ({operationId, stage, durationMs: Math.round(performance.now() - started)});
    try {
        const result = await work();
        log.info('favorites.files', {...fields(), result: 'success'});
        return result;
    } catch (error) {
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'FILE_FAVORITES_FAILED';
        log.warn('favorites.files', {...fields(), result: 'failure', code});
        throw error;
    }
}

/** One committed snapshot for the tree, directory pages and shortcuts of a file workspace. */
export class FileFavorites {
    readonly section = new FavoritesSection({
        title: t('project.favorites'), iconHTML: ACTION_ICONS.favorite, expanded: true,
        empty: t('workbench.favorites.empty'), remove: t('workbench.unfavorite'),
        report: error => this.report(error),
    });
    private paths?: Set<string>;
    private pending = 0;
    private tail = Promise.resolve();
    private loading?: Promise<void>;
    private closed = false;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly documents: FavoriteDocuments, private readonly key: string,
        private readonly open: (path: string) => Promise<void>, private readonly refresh: () => void, private initial?: unknown) {}

    private state = (path: string) => validPath(path) ? this.paths?.has(path) : undefined;
    readonly action: FavoriteAction = {
        state: node => node.kind === 'group' ? undefined : this.state(node.id),
        toggle: node => this.toggle(node.id, node.type === 'directory'),
    };
    readonly directory: NonNullable<DirectoryListOptions['favorite']> = {
        state: this.state,
        toggleEntry: entry => this.toggle(entry.id, entry.type === 'directory'),
        subscribe: changed => {
            this.listeners.add(changed);
            return () => this.listeners.delete(changed);
        },
    };

    load(force = false): Promise<void> {
        if (this.closed || (this.paths && !force)) return Promise.resolve();
        this.section.setBusy(true);
        return this.loading ??= this.enqueue('load').catch(error => {
            if (this.closed) return;
            this.section.setExpanded(true);
            this.section.setItems([{label: t('application.retry') + ' · ' + describeErrorReason(error),
                retry: () => {void this.load(true);}}]);
        }).finally(() => {this.loading = undefined; this.section.setBusy(false);});
    }

    private toggle(path: string, directory: boolean): Promise<void> {
        const active = this.state(path);
        if (active === undefined) return Promise.resolve();
        if (active) return this.remove(path);
        return this.enqueue('add', items => [{path, directory}, ...items.filter(item => item.path !== path)]);
    }

    private remove(path: string): Promise<void> {
        return this.enqueue('remove', items => items.filter(item => item.path !== path));
    }

    readonly changes: FileChangeObserver = {
        relocated: nodes => this.reconcile('relocate', nodes.map(node => node.oldPath), items => items.map(item => {
            const move = nodes.find(node => contains(node.oldPath, item.path));
            return move ? {...item, path: replacePathPrefix(item.path, move.oldPath, move.newPath)} : item;
        })),
        deleted: paths => this.reconcile('delete', paths, items =>
            items.filter(item => !paths.some(path => contains(path, item.path)))),
    };

    private reconcile(stage: string, roots: string[], change: Change): void {
        if (!this.pending && this.paths && ![...this.paths].some(path => roots.some(root => contains(root, path)))) return;
        void this.enqueue(stage, change).catch(error => this.report(error));
    }

    private enqueue(stage: string, change?: Change): Promise<void> {
        if (this.closed) return Promise.resolve();
        const operationId = randomUUID();
        ++this.pending;
        const task = this.tail.then(async () => {
            const seed = change ? undefined : this.initial;
            this.initial = undefined;
            const items = await trace('read', operationId, async () =>
                shortcuts(seed ?? (await this.documents.readUiDocuments([this.key]))[this.key]));
            const next = change ? shortcuts(change(items)) : items;
            if (change && JSON.stringify(next) !== JSON.stringify(items)) {
                await trace(stage, operationId, () => this.documents.writeUiDocuments({[this.key]: next}));
            }
            if (!this.closed) this.publish(next);
        }).finally(() => {--this.pending;});
        this.tail = task.catch(() => {});
        return task;
    }

    private publish(items: Shortcut[]): void {
        this.paths = new Set(items.map(item => item.path));
        this.section.setItems(items.map(item => this.shortcut(item)));
        for (const notify of this.listeners) notify();
        this.refresh();
    }

    private shortcut({path, directory}: Shortcut): FavoriteShortcut {
        const parts = path.slice(1).split('/');
        const title = parts.pop()!;
        return {
            title, iconHTML: fileTypeIcon(path, directory), description: path,
            parent: parts.length > 3 ? [parts[0], '…', ...parts.slice(-2)].join('/') : parts.join('/'),
            open: () => trace('open', randomUUID(), () => this.open(path)),
            remove: () => this.remove(path),
        };
    }

    private report(error: unknown): void {
        if (!this.closed) window.alert(describeErrorReason(error));
    }

    async destroy(): Promise<void> {
        this.closed = true;
        this.listeners.clear();
        this.section.destroy();
        await this.tail;
    }
}
