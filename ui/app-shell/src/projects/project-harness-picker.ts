import {t} from '@nestos/common';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import {showNameDialog} from '../files/project-dialog';

const preferenceKey = (projectId: string) => 'nestos:project-harness:' + projectId;

export function rememberHarness(projectId: string, executor: string): void {
    try {localStorage.setItem(preferenceKey(projectId), executor);}
    catch { /* Storage is optional in private browsing. */ }
}

function lastHarness(projectId: string): string | null {
    try {return localStorage.getItem(preferenceKey(projectId));}
    catch {return null;}
}

export async function pickProjectHarness(project: ProjectFolder, profiles: readonly {id: string; name: string}[],
    signal: AbortSignal, open: (executor: string) => Promise<void>, settings: () => Promise<void>): Promise<void> {
    if (signal.aborted) return;
    if (profiles.length === 1) return open(profiles[0].id);
    const title = project.displayName ?? project.name;
    if (!profiles.length) {
        const reason = document.createElement('p');
        reason.textContent = t('workbench.projectSwitcher.noHarness');
        let configure = false;
        await showNameDialog(title, '', signal, async () => { configure = true; },
            reason, {hideName: true, confirmLabel: t('project.settings')});
        if (configure && !signal.aborted) await settings();
        return;
    }
    const field = document.createElement('label');
    field.textContent = t('harness.executor');
    const select = document.createElement('select'), last = lastHarness(project.project.id);
    for (const profile of profiles) select.add(new Option(profile.name, profile.id));
    if (last && profiles.some(profile => profile.id === last)) select.value = last;
    field.append(select);
    await showNameDialog(title, '', signal, () => open(select.value),
        field, {hideName: true, confirmLabel: t('project.createSession')});
}
