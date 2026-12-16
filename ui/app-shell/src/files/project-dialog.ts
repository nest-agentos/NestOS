import { createModuleLogger, randomUUID, t } from '@nestos/common';
import type {OwnCellsProjects} from '@nestos/app-contracts/user-permissions';
import type { ProjectService } from '@nestos/app-contracts/services';
import { createProjectIdSection, deriveProjectNameFromPath } from './project-create-helpers';
import { remoteProjectFields } from './remote-project-fields';

const log = createModuleLogger('project-create');

/** Keep validation errors and the user's draft inside the dialog. */
export function showNameDialog(title: string, label: string, signal: AbortSignal,
    save: ((name: string) => Promise<void>) | undefined, extra?: HTMLElement, options?: { initialName?: string; confirmLabel?: string; hideName?: boolean; lockWhileSaving?: boolean; nameInput?: HTMLInputElement }): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const dialog = document.createElement('dialog'); dialog.className = 'project-dialog';
        dialog.setAttribute('aria-label', title);
        const heading = document.createElement('h2'); heading.textContent = title;
        const form = document.createElement('form');
        const field = document.createElement('label'); field.textContent = label;
        const input = options?.nameInput ?? document.createElement('input'); input.required = !options?.hideName; field.hidden = !!options?.hideName; input.autofocus = !options?.hideName; input.value = options?.initialName ?? ''; field.append(input);
        const status = document.createElement('p'); status.setAttribute('role', 'alert');
        const actions = document.createElement('div'); actions.className = 'project-dialog__actions';
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = t(save?'project.cancel':'action.close');
        const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = options?.confirmLabel ?? t('project.createConfirm');
        const close = () => { dialog.close(); dialog.remove(); signal.removeEventListener('abort', close); resolve(); };
        cancel.onclick = close; dialog.oncancel = event => { event.preventDefault(); if (!cancel.disabled) close(); };
        form.onsubmit = event => {
            event.preventDefault(); if (!save || submit.disabled) return; submit.disabled = true; cancel.disabled = !!options?.lockWhileSaving;
            const inputs = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>('input, textarea, select, button')).filter(item => item !== cancel && item !== submit && !item.disabled);
            inputs.forEach(item => { item.disabled = true; });
            void save(input.value.trim()).then(close).catch(error => { status.textContent = error.message; })
                .finally(() => { cancel.disabled = submit.disabled = false; inputs.forEach(item => { item.disabled = false; }); });
        };
        actions.append(cancel); if (save) actions.append(submit);
        form.append(field); if (extra) form.append(extra); form.append(status, actions);
        dialog.append(heading, form); signal.addEventListener('abort', close, { once: true });
        document.body.append(dialog); dialog.showModal();
    });
}

export async function showProjectDialog(projects: ProjectService, parent: string | null, signal: AbortSignal,
    created: (path: string) => Promise<void>, own?: OwnCellsProjects): Promise<void> {
    if (signal.aborted) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    try { await openProjectCreateDialog(projects, parent, controller.signal, created, own); }
    finally { controller.abort(); signal.removeEventListener('abort', abort); }
}

function openProjectCreateDialog(projects: ProjectService, parent: string | null, signal: AbortSignal,
    created: (path: string) => Promise<void>, own?: OwnCellsProjects): Promise<void> {
    return new Promise(resolve => {
        const dialog = document.createElement('dialog'); dialog.className = 'project-dialog project-create-dialog';
        dialog.setAttribute('aria-label', t('project.create'));
        const heading = document.createElement('h2'); heading.textContent = t('project.create');
        const form = document.createElement('form');
        const nameField = document.createElement('label'); nameField.textContent = t('project.name');
        const nameInput = document.createElement('input'); nameInput.name = 'projectName'; nameInput.required = true; nameInput.autofocus = true;
        nameField.append(nameInput);
        let manualName = false, autoFilledName = '', serverId: string | undefined;
        nameInput.addEventListener('input', () => { manualName = nameInput.value.trim().length > 0; }, { signal });
        const idSection = createProjectIdSection(nameInput, signal, () => serverId);
        const applyDerivedName = (rawPath: string) => {
            if (manualName && nameInput.value !== autoFilledName) return;
            const derived = deriveProjectNameFromPath(rawPath);
            autoFilledName = derived; manualName = false; nameInput.value = derived; idSection.sync();
        };
        const local = document.createElement('div'); local.className = 'project-create__local';
        const directory = buildLocalDirectoryPicker(projects, local, path => applyDerivedName(path));
        const remote = projects.remoteMounts && !projects.remoteMounts.cellsConfigurationReadonly
            ? remoteProjectFields(projects, form, local, signal, {
                onPathChange: applyDerivedName,
                onServerChange: id => { serverId = id; idSection.sync(); },
                onModeChange: isRemote => {
                    if (!isRemote && (!manualName || nameInput.value === autoFilledName)) { autoFilledName = ''; manualName = false; nameInput.value = ''; idSection.sync(); nameInput.focus(); }
                },
            }) : undefined;
        form.append(nameField, local, idSection.element);
        const status = document.createElement('p'); status.setAttribute('role', 'alert');
        const actions = document.createElement('div'); actions.className = 'project-dialog__actions';
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = t('project.cancel');
        const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = t('project.createConfirm');
        actions.append(cancel, submit); form.append(status, actions);
        const close = () => { dialog.close(); dialog.remove(); signal.removeEventListener('abort', close); resolve(); };
        if (own && projects.remoteMounts?.cellsConfigurationReadonly) {
            const mount = document.createElement('button');
            mount.type = 'button'; mount.textContent = t('project.ownVmm.mount');
            actions.prepend(mount);
            mount.onclick = () => {
                mount.disabled = true; status.textContent = '';
                void showOwnProjectPicker(own, signal, async path => {await created(path); close();})
                    .catch(error => {status.textContent = error instanceof Error ? error.message : t('project.ownVmm.unavailable');})
                    .finally(() => {mount.disabled = false;});
            };
        }
        cancel.onclick = close; dialog.oncancel = event => { event.preventDefault(); close(); };
        form.onsubmit = event => {
            event.preventDefault(); if (submit.disabled) return;
            submit.disabled = true; status.textContent = '';
            const controls = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>('input, textarea, select, button'))
                .filter(item => item !== cancel && item !== submit && !item.disabled);
            controls.forEach(item => { item.disabled = true; });
            void submitProject(projects, parent, nameInput.value.trim(), idSection.input.value.trim() || undefined, directory.value(), remote, signal, created)
                .then(close).catch(error => { status.textContent = error instanceof Error ? error.message : String(error); })
                .finally(() => { submit.disabled = false; controls.forEach(item => { item.disabled = false; }); });
        };
        dialog.append(heading, form); signal.addEventListener('abort', close, { once: true });
        document.body.append(dialog); dialog.showModal();
    });
}

async function showOwnProjectPicker(own: OwnCellsProjects, signal: AbortSignal, created: (path: string) => Promise<void>): Promise<void> {
    const overview = await own.overview(signal);
    if (signal.aborted) return;
    const choices = overview.projects.filter(project => !project.mounted);
    const content = document.createElement('div');
    const picker = document.createElement('select');
    picker.setAttribute('aria-label', t('project.ownVmm.project'));
    for (const project of choices) picker.add(new Option(project.name, project.id));
    if (choices.length) content.append(picker);
    else content.textContent = t(overview.serverId ? 'project.ownVmm.empty' : 'project.ownVmm.unavailable');
    const attach = choices.length ? async () => {
        const result = await own.mount(picker.value, randomUUID());
        await created(result.path);
    } : undefined;
    await showNameDialog(t('project.ownVmm.mount'), '', signal, attach, content, {hideName:true, confirmLabel:t('project.ownVmm.confirm')});
}

function buildLocalDirectoryPicker(projects: ProjectService, container: HTMLElement, onPicked: (path: string) => void): { value(): string | undefined } {
    let selected: string | undefined;
    if (!projects.canSelectDirectory) { container.hidden = true; return { value: () => selected }; }
    const label = document.createElement('label'); label.textContent = t('project.localDirectory');
    const button = document.createElement('button'); button.type = 'button'; button.className = 'project-create__directory-button'; button.textContent = t('project.chooseDirectory');
    const errorHint = document.createElement('small'); errorHint.className = 'project-create__directory-error';
    button.onclick = () => {
        errorHint.textContent = '';
        void projects.chooseDirectory().then(path => {
            if (!path) return;
            selected = path.startsWith('host:') ? path : `host:${path}`;
            button.textContent = path;
            onPicked(path);
        }).catch(error => { errorHint.textContent = error instanceof Error ? error.message : String(error); });
    };
    label.append(button); container.append(label, errorHint);
    return { value: () => selected };
}

async function submitProject(projects: ProjectService, parent: string | null, name: string, projectId: string | undefined,
    directory: string | undefined, remote: ReturnType<typeof remoteProjectFields> | undefined,
    signal: AbortSignal, created: (path: string) => Promise<void>): Promise<void> {
    const operationId = randomUUID(), started = performance.now(), mode = remote?.isRemote() ? 'remote' : 'local';
    try {
        const project = remote?.isRemote()
            ? await projects.createRemote(name, parent, remote.connection.value, remote.path.value.trim(), remote.writable.checked ? 'rw' : 'ro',
                { signal, timeoutMs: 10000, createDirectory: remote.createDirectory.checked, projectId })
            : await projects.create(name, parent, directory, projectId);
        await created(project.path);
        log.info('project.create.submit', { operationId, operation: 'project.create', stage: 'submit', mode, result: 'success', customId: !!projectId, durationMs: Math.round(performance.now() - started) });
    } catch (error) {
        const raw = (error as { code?: string })?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'PROJECT_CREATE_FAILED';
        log.warn('project.create.submit', { operationId, operation: 'project.create', stage: 'submit', mode, result: 'failure', code, durationMs: Math.round(performance.now() - started) });
        throw error;
    }
}
