import type {SessionFolder} from '@nestos/llm-session/contracts';

/** Conversation folders belong to their nearest project, including nested projects with restricted access. */
export function projectSessionGroups(folders: readonly SessionFolder[], roots: readonly string[]): Map<string, string[]> {
    const boundaries = new Set([...roots, ...folders.filter(folder => folder.project).map(folder => folder.path)]);
    const groups = new Map(roots.map(root => [root, [root]]));
    for (const folder of folders) {
        if (boundaries.has(folder.path)) continue;
        let parent = folder.parentPath;
        while (parent && !boundaries.has(parent)) parent = parent.slice(0, parent.lastIndexOf('/'));
        if (parent) groups.get(parent)?.push(folder.path);
    }
    return groups;
}
