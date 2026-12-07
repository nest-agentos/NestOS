interface SessionRelationship {
    id: string;
    folder?: string | null;
    parentSessionId?: string | null;
}

/** Expand only actual descendants within the caller's summary scope. */
export function sessionSubtreeIds(roots: readonly string[], rows: readonly SessionRelationship[]): string[] {
    const byId = new Map(rows.map(row => [row.id, row]));
    const children = new Map<string, string[]>();
    for (const row of rows) {
        const parent = row.parentSessionId && byId.get(row.parentSessionId);
        if (!parent || (parent.folder ?? null) !== (row.folder ?? null)) continue;
        const group = children.get(parent.id) ?? [];
        group.push(row.id);
        children.set(parent.id, group);
    }
    const ids = new Set(roots);
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    return [...ids];
}
