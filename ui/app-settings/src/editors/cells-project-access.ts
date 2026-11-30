import {createModuleLogger, escapeHTML as e, randomUUID, t} from '@nestos/common';
import type {CellsIdentityManagement, CellsProjectChoice, CellsProjectChange} from '@nestos/app-contracts/user-permissions';

const log = createModuleLogger('user-permissions');

export function cellsProjectAccessMarkup(users: string[]): string {
    return `<section><h3>${e(t('userPermissions.projects'))}</h3>
        <form class="user-permissions__form" data-cells-project-access>
            ${field(t('userPermissions.user'), `<select name="userId">${users.map(user => option(user, user)).join('')}</select>`)}
            <button type="button" class="settings-btn settings-btn--secondary" data-load-cells-projects>${e(t('userPermissions.loadProjects'))}</button>
            ${field(t('userPermissions.registeredProject'), '<select name="remote"></select>')}
            ${field(t('userPermissions.localProjectId'), '<input name="projectId" required pattern="[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,63}">')}
            ${field(t('userPermissions.access'), `<select name="access">${option('ro', t('userPermissions.readOnly'))}${option('rw', t('userPermissions.readWrite'))}</select>`)}
            <div class="user-permissions__actions">
                <button type="submit" class="settings-btn" value="assign">${e(t('userPermissions.assignProject'))}</button>
                <button type="submit" class="settings-btn settings-btn--secondary" value="revoke">${e(t('userPermissions.revokeProject'))}</button>
            </div>
            <p data-cells-project-status role="status" aria-live="polite"></p>
        </form></section>`;
}

export function bindCellsProjectAccess(form: HTMLFormElement, service: CellsIdentityManagement, serverId: string): () => void {
    const lifetime = new AbortController(), {signal} = lifetime;
    const status = form.querySelector<HTMLElement>('[data-cells-project-status]')!;
    const target = form.elements.namedItem('remote') as HTMLSelectElement;
    const user = form.elements.namedItem('userId') as HTMLSelectElement;
    const load = form.querySelector<HTMLButtonElement>('[data-load-cells-projects]')!;
    let choices: CellsProjectChoice[] = [];
    user.addEventListener('change', () => {choices = []; syncChoices(target, choices);}, {signal});
    target.addEventListener('change', () => selectChoice(form, choices), {signal});
    load.addEventListener('click', () => void run(form, status, 'cells.project.list', async () => {
        choices = await service.listProjects!(user.value, serverId, signal);
        syncChoices(target, choices);
        return choices.length ? '' : t('userPermissions.noProjects');
    }), {signal});
    form.addEventListener('submit', event => {
        event.preventDefault();
        const revoke = (event.submitter as HTMLButtonElement | undefined)?.value === 'revoke';
        void run(form, status, 'cells.project.access', async () => {
            const change = readChange(form, serverId, revoke);
            await service.changeProject!(change);
            return t(revoke ? 'userPermissions.projectRevoked' : 'userPermissions.projectAssigned');
        });
    }, {signal});
    return () => lifetime.abort();
}

function selectChoice(form: HTMLFormElement, choices: CellsProjectChoice[]) {
    const choice = choices.find(project => project.id === (form.elements.namedItem('remote') as HTMLSelectElement).value);
    const id = form.elements.namedItem('projectId') as HTMLInputElement;
    if (choice && !id.value) id.value = choice.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 55);
    const access = form.elements.namedItem('access') as HTMLSelectElement;
    access.options[1].disabled = choice?.access !== 'rw';
    if (access.options[1].disabled) access.value = 'ro';
}

function syncChoices(select: HTMLSelectElement, choices: CellsProjectChoice[]) {
    select.innerHTML = option('', t('userPermissions.projectRequired')) + choices.map(choice => option(choice.id, choice.name)).join('');
}
function readChange(form: HTMLFormElement, serverId: string, revoke: boolean): CellsProjectChange {
    const data = new FormData(form);
    const target = {userId: String(data.get('userId')), projectId: String(data.get('projectId')).trim()};
    if (revoke) return {...target, access: 'none'};
    const serverProjectId = String(data.get('remote') ?? '');
    if (!serverProjectId) throw new Error(t('userPermissions.projectRequired'));
    return {...target, serverId, serverProjectId, access: data.get('access') === 'rw' ? 'rw' : 'ro'};
}

async function run(form: HTMLFormElement, status: HTMLElement, operation: string, action: () => Promise<string>) {
    if (form.dataset.busy) return;
    form.dataset.busy = 'true';
    const operationId = randomUUID(), started = performance.now();
    const event = (result: string, code?: string) => ({operation, operationId, result, code, stage: 'request', durationMs: Math.round(performance.now() - started)});
    const buttons = form.querySelectorAll('button'), user = form.elements.namedItem('userId') as HTMLSelectElement;
    for (const element of buttons) element.disabled = true;
    user.disabled = operation === 'cells.project.list';
    try {status.textContent = await action(); log.info(operation, event('success'));}
    catch (error) {
        status.textContent = error instanceof Error ? error.message : t('userPermissions.failed');
        const code = (error as {code?: unknown})?.code;
        log.warn(operation, event('failure', typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CELLS_PROJECT_ACCESS_FAILED'));
    } finally {
        user.disabled = false; for (const element of buttons) element.disabled = false; delete form.dataset.busy;
    }
}

function option(value: string, text: string) {return `<option value="${e(value)}">${e(text)}</option>`;}
function field(label: string, control: string) {return `<label class="user-permissions__field"><span>${e(label)}</span>${control}</label>`;}
