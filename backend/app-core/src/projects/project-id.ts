import {FSError} from '@nestos/vfs-core';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {projectIdBase} from '@nestos/app-contracts';

/** Human-readable project IDs are scoped to one project catalog. */
export function validateProjectId(id: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new FSError('EINVAL', 'Project ID must contain 1–64 letters, digits, hyphens or underscores and start with a letter or digit');
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw new FSError('EINVAL', 'Use a readable project ID instead of a UUID');
    return id;
}
export function allocateProjectId(name: string, existing: readonly string[], requested?: string, serverId?: string): string {
    const used = new Set(existing.map(id => id.toLowerCase()));
    used.add(SUPERADMIN_PROJECT_ID);
    if (requested !== undefined) {
        const id = validateProjectId(requested);
        if (used.has(id.toLowerCase())) throw new FSError('EEXIST', 'Project ID already exists');
        return id;
    }
    const base = projectIdBase(name, serverId);
    let id = base;
    for (let suffix = 2; used.has(id.toLowerCase()); suffix++) {
        const ending = `-${suffix}`;
        id = base.slice(0, 64 - ending.length) + ending;
    }
    return id;
}
