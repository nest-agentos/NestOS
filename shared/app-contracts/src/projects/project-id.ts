const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Derive the first candidate; the host allocates it in the project catalog. */
export function projectIdBase(name: string, serverId?: string): string {
    const slug = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
    const project = slug && !uuidPattern.test(slug) ? slug : 'project';
    const prefix = serverId?.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 48);
    return prefix ? `${prefix}-${project.slice(0, 63 - prefix.length)}` : project;
}
