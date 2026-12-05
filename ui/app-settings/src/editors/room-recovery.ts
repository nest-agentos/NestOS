import {escapeHTML, getLocale, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, RoomRecoveryChange, RoomRecoveryRequest, RoomRecoveryView} from '@nestos/app-contracts/services';
import {Modal, Toast} from '@nestos/ui-common-adapter';
import {roomRecoveryDiff} from './room-recovery-diff';

export type RoomRecoveryPort = Required<Pick<ApplicationBackend, 'roomRecovery' | 'changeRoomRecovery'>>;
type Selection = Omit<Extract<RoomRecoveryRequest, {kind: 'settings'}>, 'operationId' | 'kind' | 'versionId'>;
type ReadRequest = {[K in RoomRecoveryRequest['kind']]: Omit<Extract<RoomRecoveryRequest, {kind: K}>, 'operationId'>}[RoomRecoveryRequest['kind']];
type SettingsView = Extract<RoomRecoveryView, {kind: 'settings'}>;

export class RoomRecoverySection {
    private details?: HTMLDetailsElement;
    private settings?: SettingsView;
    private generation = 0;
    private busy = false;

    constructor(private readonly port: RoomRecoveryPort, private readonly openRoom: (selection: Selection) => Promise<void>) {}

    mount(host: HTMLElement): void {
        const open = this.details?.open;
        this.generation++;
        this.settings = undefined;
        host.innerHTML = `<details class="settings-section"><summary>${escapeHTML(t('roomRecovery.title'))}</summary>
            <p>${escapeHTML(t('roomRecovery.help'))}</p>
            ${selectHTML('project')}${selectHTML('room')}${selectHTML('version')}
            <form data-backup hidden><label>${escapeHTML(t('roomRecovery.backupName'))} <input name="name" required></label>
                <button class="settings-btn settings-btn--secondary">${escapeHTML(t('roomRecovery.backup'))}</button></form>
            <p data-status role="status"></p><div data-preview></div>
            <button data-open hidden class="settings-btn settings-btn--secondary">${escapeHTML(t('roomRecovery.openRoom'))}</button>
            <button data-restore hidden class="settings-btn settings-btn--primary">${escapeHTML(t('roomRecovery.restore'))}</button></details>`;
        const details = host.querySelector('details')!;
        this.details = details;
        details.addEventListener('toggle', () => this.onToggle(details));
        details.addEventListener('change', event => {if (event.target instanceof HTMLSelectElement) void this.select(event.target.name);});
        details.querySelector('form')!.addEventListener('submit', event => {event.preventDefault(); void this.backup();});
        this.element('[data-restore]').onclick = () => this.confirmRestore();
        this.element('[data-open]').onclick = () => {void this.openRoom(this.selection()).catch(error => this.showError(error));};
        if (open) details.open = true;
    }

    destroy(): void { this.generation++; this.details = undefined; }

    async refresh(): Promise<void> {
        if (!this.details?.open || this.busy) return;
        const {projectId, roomId} = this.selection();
        if (roomId) await this.load({kind: 'settings', projectId, roomId, versionId: this.value('version') || undefined});
        else if (projectId) await this.load({kind: 'rooms', projectId});
        else await this.load({kind: 'projects'});
    }

    private onToggle(details: HTMLDetailsElement): void {
        if (this.details !== details || this.busy) return;
        if (details.open) void this.refresh();
        else this.generation++;
    }

    private async select(name: string): Promise<void> {
        const selection = this.selection();
        this.settings = undefined;
        if (name === 'project') this.populate('room', []);
        if (name !== 'version') this.populate('version', []);
        if (!selection.projectId || (name === 'room' && !selection.roomId)) {
            this.generation++; this.status(''); this.renderSettings(); return;
        }
        if (name === 'project') return this.load({kind: 'rooms', projectId: selection.projectId});
        await this.load({kind: 'settings', ...selection, versionId: this.value('version') || undefined});
    }

    private async load(request: ReadRequest): Promise<void> {
        const generation = ++this.generation;
        this.settings = undefined; this.renderSettings(); this.status(t('roomRecovery.loading'));
        try {
            const view = await this.port.roomRecovery({...request, operationId: randomUUID()});
            if (generation === this.generation) this.present(view, request.kind === 'settings' ? request.versionId : undefined);
        } catch (error) {
            if (generation !== this.generation) return;
            this.showError(error);
            if (request.kind === 'settings' && request.versionId && errorCode(error) === 'ROOM_SETTINGS_VERSION_NOT_FOUND') {
                this.populate('version', []);
            }
        }
    }

    private present(view: RoomRecoveryView, versionId?: string): void {
        this.status('');
        if (view.kind === 'projects') this.populate('project', view.projects);
        if (view.kind === 'rooms') {
            this.populate('room', view.rooms.map(room => ({id: room.id, name: room.updatedAt === undefined ? room.title
                : `${room.title} · ${new Date(room.updatedAt).toLocaleString(getLocale())}`})));
            if (!view.rooms.length) this.status(t('roomRecovery.emptyRooms'));
        }
        if (view.kind === 'settings') {
            this.settings = view;
            this.populate('version', view.versions.map(version => ({id: version.id, name:
                `${version.name ?? t('roomRecovery.automatic')} · ${new Date(version.createdAt).toLocaleString(getLocale())}`})), versionId);
            if (view.busy) this.status(t('roomRecovery.busy'));
            else if (!view.versions.length) this.status(t('roomRecovery.emptyHistory'));
            this.renderSettings();
        }
    }

    private renderSettings(): void {
        const comparison = this.settings?.comparison;
        const unavailable = comparison?.unavailableMembers ?? [];
        this.element('[data-backup]').hidden = !this.settings;
        this.element('[data-open]').hidden = !this.value('room');
        const restore = this.element<HTMLButtonElement>('[data-restore]');
        restore.hidden = !comparison;
        restore.disabled = this.busy || !!this.settings?.busy || (!!comparison && JSON.stringify(comparison.current) === JSON.stringify(comparison.previous));
        this.element<HTMLButtonElement>('[data-backup] button').disabled = this.busy || !!this.settings?.busy;
        this.element('[data-preview]').innerHTML = comparison ? roomRecoveryDiff(comparison) + (unavailable.length
            ? `<p role="status">${escapeHTML(t('roomRecovery.unavailableMembers', {members: unavailable.join(', ')}))}</p>` : '') : '';
    }

    private async backup(): Promise<void> {
        if (!this.settings || this.settings.busy) return;
        const input = this.element<HTMLInputElement>('input[name="name"]');
        await this.commit({...this.selection(), kind: 'backup', name: input.value, revision: this.settings.revision});
    }

    private confirmRestore(): void {
        if (!this.settings?.comparison || this.settings.busy) return;
        const request = {...this.selection(), kind: 'restore' as const, versionId: this.value('version'), revision: this.settings.revision};
        new Modal(t('roomRecovery.restore'), `<p>${escapeHTML(t('roomRecovery.confirm'))}</p>`, {
            confirmText: t('roomRecovery.restore'), cancelText: t('action.cancel'), onConfirm: () => this.commit(request),
        }).show();
    }

    private async commit(request: Omit<Extract<RoomRecoveryChange, {kind: 'backup'}>, 'operationId'> |
        Omit<Extract<RoomRecoveryChange, {kind: 'restore'}>, 'operationId'>): Promise<void> {
        if (!this.details || this.busy) return;
        this.busy = true;
        const details = this.details;
        this.setSelectsDisabled(true); this.renderSettings();
        try {
            await this.port.changeRoomRecovery({...request, operationId: randomUUID()});
            if (this.details !== details) return;
            this.element<HTMLInputElement>('input[name="name"]').value = '';
            Toast.success(t(request.kind === 'backup' ? 'roomRecovery.backedUp' : 'roomRecovery.restored'));
            if (details.open) await this.load({kind: 'settings', projectId: request.projectId, roomId: request.roomId});
        } catch (error) {
            if (this.details === details) this.showError(error);
        } finally {
            this.busy = false;
            if (this.details === details) { this.setSelectsDisabled(false); this.renderSettings(); }
        }
    }

    private setSelectsDisabled(disabled: boolean): void {
        this.details?.querySelectorAll('select').forEach(select => {select.disabled = disabled || select.options.length < 2;});
    }

    private element<T extends HTMLElement = HTMLElement>(selector: string): T { return this.details!.querySelector<T>(selector)!; }
    private value(name: string): string { return this.element<HTMLSelectElement>(`select[name="${name}"]`).value; }
    private selection(): Selection { return {projectId: this.value('project'), roomId: this.value('room')}; }
    private status(message: string): void { this.element('[data-status]').textContent = message; }

    private populate(name: string, options: {id: string; name: string}[], selected = ''): void {
        const select = this.element<HTMLSelectElement>(`select[name="${name}"]`);
        select.replaceChildren(new Option(t('roomRecovery.select'), ''), ...options.map(option => new Option(option.name, option.id)));
        select.value = options.some(option => option.id === selected) ? selected : '';
        select.disabled = this.busy || !options.length;
    }

    private showError(error: unknown): void {
        const code = errorCode(error);
        const message = code === 'ROOM_BACKUP_LIMIT' || code === 'ROOM_BACKUP_NAME_INVALID' || code === 'ROOM_SETTINGS_VERSION_NOT_FOUND'
            ? t(`roomRecovery.error.${code}`) : code === 'ROOM_CONFLICT' || code === 'ROOM_BUSY' || code === 'ROOM_BUDGET_BELOW_USAGE'
                ? t(`room.error.${code}`) : t('roomRecovery.error', {code});
        this.status(message);
    }
}

function errorCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'ROOM_FAILED';
}

function selectHTML(name: 'project' | 'room' | 'version'): string {
    return `<label>${escapeHTML(t(`roomRecovery.${name}`))} <select name="${name}" disabled>
        <option value="">${escapeHTML(t('roomRecovery.select'))}</option></select></label>`;
}
