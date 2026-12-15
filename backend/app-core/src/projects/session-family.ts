import type { ISessionRepository, SessionSummary } from '@nestos/llm-session';

export async function folderSessionSummaries(repository: ISessionRepository, folder: string | null): Promise<SessionSummary[]> {
    if (repository.listSummariesInFolder) return repository.listSummariesInFolder(folder);
    const items: SessionSummary[] = [];
    let cursor: string | undefined;
    do {
        const page = await repository.listSummaryPage(folder, {cursor, limit: 50, includeParentTitles: false});
        items.push(...page.items);
        cursor = page.nextCursor;
    } while (cursor);
    return items;
}

type FamilyMember = {id: string; folder?: string | null; parentSessionId?: string | null};

export function sessionFamilies<T extends FamilyMember>(sessions: T[]) {
    const roots = sessionFamilyRoots(sessions), groups = new Map<string, T[]>();
    for (const session of sessions) {
        const id = roots.get(session.id)!;
        const group = groups.get(id) ?? [];
        group.push(session); groups.set(id, group);
    }
    return groups;
}

/** A damaged relation remains reachable as a root instead of disappearing from navigation. */
export function sessionFamilyRoots(sessions: FamilyMember[]): Map<string, string> {
    const byId = new Map(sessions.map(item => [item.id, item]));
    const roots = new Map<string, string>();
    for (const session of sessions) {
        const path: string[] = [];
        let current = session;
        while (!roots.has(current.id) && !path.includes(current.id)) {
            path.push(current.id);
            const parent = current.parentSessionId ? byId.get(current.parentSessionId) : undefined;
            if (!parent || (parent.folder ?? null) !== (current.folder ?? null)) break;
            current = parent;
        }
        const cycle = path.indexOf(current.id);
        const root = roots.get(current.id) ?? (cycle >= 0 && current.parentSessionId && path.includes(current.parentSessionId)
            ? path.slice(cycle).sort()[0]! : current.id);
        for (const id of path) roots.set(id, root);
    }
    return roots;
}
