import type {ProjectFolder} from '@nestos/app-contracts/services';
import type {ISessionRepository, SessionFolder} from '@nestos/llm-session';

export const RETIRED_PROJECT_PREFIX = '/.retired-project-';

/** Combine a prepared project catalog with organization records without more storage reads. */
export function navigationFolders(projects: readonly ProjectFolder[], folders: readonly SessionFolder[]): SessionFolder[] {
    const paths = new Set(projects.map(project => project.path)), owners = new Set<string>();
    for (const project of projects) for (const ancestor of ancestors(project.path)) owners.add(ancestor);
    const children = folders.filter(folder => !folder.project &&
        (owners.has(folder.path) || ancestors(folder.path).some(parent => paths.has(parent))));
    const existing = new Set(children.map(folder => folder.path));
    const sections = projects.filter(project => !existing.has(project.path + '/@sessions'))
        .map(project => ({path: project.path + '/@sessions', name: '@sessions', parentPath: project.path, updatedAt: project.updatedAt}));
    return [...projects, ...children, ...sections];
}

function ancestors(path: string): string[] {
    const result: string[] = [];
    for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) result.push(path.slice(0, i));
    return result;
}

/** Resolve candidate roots without projecting every other project's remote mounts. */
export class ProjectFolderIndex {
    constructor(private readonly repository: Pick<ISessionRepository,'listFolders'|'subscribe'>) {}

    async candidates(path: string, folders?: readonly SessionFolder[]): Promise<SessionFolder[]> {
        if (folders) return folders.filter(item => item.project && (path === item.path || path.startsWith(item.path + '/')))
            .sort((a, b) => b.path.length - a.path.length);
        const index = await this.read();
        return [path, ...ancestors(path)].flatMap(key => index.get(key) ?? []);
    }

    private pendingIndex?: Promise<Map<string, SessionFolder>>;
    /** Only the raw index is shared. Visibility and mount resolution belong to each lookup. */
    private read(): Promise<Map<string, SessionFolder>> {
        if (this.pendingIndex) return this.pendingIndex;
        const work = this.repository.listFolders().then(folders => {
            const index = new Map<string, SessionFolder>();
            for (const folder of folders) if (folder.project && !index.has(folder.path)) index.set(folder.path, folder);
            return index;
        });
        this.pendingIndex = work;
        const clear = () => {if (this.pendingIndex === work) this.pendingIndex = undefined;};
        const stop = this.repository.subscribe(clear);
        void work.finally(() => {clear(); stop();}).catch(() => {});
        return work;
    }
}
