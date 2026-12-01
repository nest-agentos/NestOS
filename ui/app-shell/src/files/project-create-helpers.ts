import { t } from '@nestos/common';
import { projectIdBase } from '@nestos/app-contracts';

const ASCII_PRINTABLE = /^[\x20-\x7E]+$/;
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Extract the final path segment as a default project name. */
export function deriveProjectNameFromPath(rawPath: string): string {
    const trimmed = rawPath.trim().replace(/^host:/, '').replace(/[\\/]+$/, '');
    if (!trimmed) return '';
    return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
}

/** Mirror backend slug rules when a project name is pure ASCII so users can preview meaningful IDs. */
export function deriveAsciiProjectId(name: string): string | null {
    const trimmed = name.trim();
    if (!trimmed || !ASCII_PRINTABLE.test(trimmed)) return null;
    const slug = trimmed.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
    return slug && !UUID_PATTERN.test(slug) ? slug : null;
}

/** Collapsible optional project ID field with live ASCII auto-ID preview. */
export function createProjectIdSection(nameInput: HTMLInputElement, signal: AbortSignal, serverId: () => string | undefined): {
    element: HTMLDetailsElement;
    input: HTMLInputElement;
    sync(): void;
} {
    const details = document.createElement('details');
    details.className = 'project-create__id';
    const summary = document.createElement('summary');
    summary.className = 'project-create__id-summary';
    const label = document.createElement('label');
    label.textContent = t('project.id');
    const input = document.createElement('input');
    input.name = 'projectId';
    input.setAttribute('aria-label', t('project.id'));
    input.pattern = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}';
    input.maxLength = 64;
    label.append(input);
    const hint = document.createElement('small');
    hint.textContent = t('project.idCustomHint');
    details.append(summary, label, hint);

    const sync = () => {
        const custom = input.value.trim();
        if (custom) { summary.textContent = t('project.idCustomPreview', { id: custom }); return; }
        const name = nameInput.value.trim();
        if (!name) { summary.textContent = t('project.idAuto'); input.placeholder = ''; return; }
        const remote = serverId();
        const derived = remote ? projectIdBase(name, remote) : deriveAsciiProjectId(name);
        input.placeholder = derived ?? '';
        summary.textContent = derived ? t('project.idAutoPreview', { id: derived }) : t('project.idSuggestCustom');
    };
    nameInput.addEventListener('input', sync, { signal });
    input.addEventListener('input', sync, { signal });
    sync();
    return { element: details, input, sync };
}
