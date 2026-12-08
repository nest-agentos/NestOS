import {escapeHTML, getLocale, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend, DiscussionGroup, DiscussionGroupChange, DiscussionGroupEntry, DiscussionGroupsView, DiscussionGroupSummary} from '@nestos/app-contracts/services';
import {Modal, Toast} from '@nestos/ui-common-adapter';
import {action, discussionGroupForm, emptyDiscussionGroup, field} from './discussion-group-fields';

export interface DiscussionGroupControls extends Required<Pick<ApplicationBackend, 'discussionGroups' | 'changeDiscussionGroup'>> {
    defaults(): readonly {id: string; group: DiscussionGroup}[];
}
type History = Extract<DiscussionGroupsView, {kind: 'history'}>;
type Change = Omit<Extract<DiscussionGroupChange, {kind: 'save'}>, 'operationId' | 'id' | 'revision'>
    | Omit<Extract<DiscussionGroupChange, {kind: 'restore'}>, 'operationId' | 'id' | 'revision'> | {kind: 'reset'};

export class DiscussionGroupsSection {
    private root?: HTMLDetailsElement;
    private readonly groups = document.createElement('select');
    private readonly status = document.createElement('p');
    private readonly editor = document.createElement('div');
    private readonly versions = document.createElement('div');
    private readonly newGroup = action(t('discussionGroups.new'), () => this.create(emptyDiscussionGroup()));
    private entries: DiscussionGroupSummary[] = [];
    private active?: DiscussionGroupEntry;
    private generation = 0;
    private busy = false;
    private loaded = false;
    private draftChanged = false;

    constructor(private readonly port: DiscussionGroupControls) {}

    mount(host: HTMLElement): void {
        const root = document.createElement('details'), summary = document.createElement('summary');
        const help = document.createElement('p');
        root.open = this.root?.open ?? false;
        root.className = 'settings-section';
        summary.textContent = t('discussionGroups.title');
        help.textContent = t('discussionGroups.help');
        this.status.setAttribute('role', 'status');
        this.groups.onchange = () => {void this.open(this.groups.value);};
        this.newGroup.disabled = !this.loaded;
        root.append(summary, help, field(t('discussionGroups.select'), this.groups), this.newGroup, this.status, this.editor, this.versions);
        this.root = root;
        root.addEventListener('toggle', () => {if (root === this.root && root.open && !this.loaded) void this.refresh();});
        host.replaceChildren(root);
    }

    async refresh(): Promise<void> {
        if (!this.root || (!this.root.open && !this.loaded) || this.busy) return;
        await this.load(async current => {
            const index = await this.port.discussionGroups({kind: 'index', operationId: randomUUID()});
            if (!current() || index.kind !== 'index') return;
            this.entries = index.groups;
            this.loaded = true;
            this.list();
            if (!this.draftChanged && this.active && (this.active.revision || this.defaultGroup(this.active.id))) {
                await this.open(this.active.id);
            }
        });
    }

    destroy(): void { this.generation++; this.root = undefined; }

    private list(): void {
        const items = new Map(this.port.defaults().map(({id, group}) => [id, group.name]));
        for (const {id, name} of this.entries) if (name !== null) items.set(id, name);
        this.groups.replaceChildren(new Option(t('discussionGroups.select'), ''),
            ...[...items].map(([id, name]) => new Option(name, id)));
        this.groups.value = items.has(this.active?.id ?? '') ? this.active!.id : '';
        this.newGroup.disabled = !this.loaded || this.busy;
    }

    private create(group: DiscussionGroup): void {
        this.generation++;
        this.active = {id: randomUUID(), revision: 0, group};
        this.draftChanged = true;
        this.status.textContent = '';
        this.groups.value = '';
        this.versions.replaceChildren();
        this.renderEditor();
        this.editor.querySelector('input')?.focus();
    }

    private async open(id: string): Promise<void> {
        this.active = undefined;
        this.draftChanged = false;
        this.editor.replaceChildren(); this.versions.replaceChildren();
        if (!id) {this.generation++; this.status.textContent = ''; return;}
        await this.load(async current => {
            const view = await this.port.discussionGroups({kind: 'history', id, operationId: randomUUID()});
            if (current() && view.kind === 'history') this.showGroup(view);
        });
    }

    private showGroup(view: History): void {
        this.active = view.entry;
        this.renderEditor();
        this.renderVersions(view);
    }

    private renderEditor(): void {
        const entry = this.active;
        const group = entry && (entry.group ?? this.defaultGroup(entry.id));
        if (!entry || !group) return;
        const form = discussionGroupForm(group, draft => {void this.change(entry, {kind: 'save', group: draft});});
        form.addEventListener('input', () => {this.draftChanged = true;});
        if (entry.revision || this.defaultGroup(entry.id)) {
            form.append(action(t('discussionGroups.copy'), () => this.create({...group, name: ''})));
        }
        if (entry.group && this.defaultGroup(entry.id)) form.append(action(t('discussionGroups.reset'), () => this.confirm(entry, {kind: 'reset'})));
        this.editor.replaceChildren(form);
    }

    private renderVersions(view: History): void {
        const label = document.createElement('p');
        label.textContent = t('discussionGroups.emptyHistory');
        if (!view.versions.length) {this.versions.replaceChildren(label); return;}
        const selected = document.createElement('select'), preview = document.createElement('pre');
        selected.append(new Option(t('discussionGroups.selectVersion'), ''), ...view.versions.map(version => new Option(
            version.isDefault ? t('discussionGroups.defaultVersion') : new Date(version.savedAt).toLocaleString(getLocale()), String(version.revision))));
        const restore = action(t('discussionGroups.restore'), () => this.confirm(view.entry, {kind: 'restore', version: Number(selected.value)}));
        restore.disabled = true;
        preview.className = 'discussion-groups__preview';
        selected.onchange = () => {
            restore.disabled = true; preview.textContent = '';
            if (selected.value) void this.loadVersion(view.entry.id, Number(selected.value), preview, restore);
            else {this.generation++; this.status.textContent = '';}
        };
        this.versions.replaceChildren(field(t('discussionGroups.version'), selected), restore, preview);
    }

    private async loadVersion(id: string, version: number, preview: HTMLElement, restore: HTMLButtonElement): Promise<void> {
        await this.load(async current => {
            const view = await this.port.discussionGroups({kind: 'history', id, version, operationId: randomUUID()});
            if (!current() || view.kind !== 'history' || !preview.isConnected || view.previous === undefined) return;
            const group = view.previous ?? this.defaultGroup(id);
            preview.textContent = group ? summarize(group) : t('discussionGroups.defaultPreview');
            restore.disabled = false;
        });
    }

    private defaultGroup(id: string): DiscussionGroup | undefined {return this.port.defaults().find(item => item.id === id)?.group;}

    private confirm(entry: DiscussionGroupEntry, change: Change): void {
        new Modal(t(change.kind === 'reset' ? 'discussionGroups.reset' : 'discussionGroups.restore'),
            `<p>${escapeHTML(t('discussionGroups.confirm'))}</p>`, {confirmText: t('action.confirm'),
                cancelText: t('action.cancel'), onConfirm: () => this.change(entry, change)}).show();
    }

    private async change(entry: DiscussionGroupEntry, change: Change): Promise<void> {
        if (!this.root || this.busy || entry !== this.active) return;
        this.generation++; this.busy = true; this.setDisabled(true);
        let saved: DiscussionGroupEntry | undefined;
        try {
            saved = await this.port.changeDiscussionGroup({...change, id: entry.id, revision: entry.revision, operationId: randomUUID()});
            if (!this.root) return;
            this.entries = [...this.entries.filter(item => item.id !== saved!.id), {id: saved.id, name: saved.group?.name ?? null}];
            this.active = saved; this.list();
            Toast.success(t(change.kind === 'save' ? 'discussionGroups.saved' : 'discussionGroups.restored'));
        } catch (error) {if (this.root) this.status.textContent = errorMessage(error);}
        finally {this.busy = false; if (this.root) this.setDisabled(false);}
        if (saved && this.root) await this.open(saved.id);
    }

    private setDisabled(disabled: boolean): void {
        this.groups.disabled = disabled;
        this.newGroup.disabled = disabled;
        this.editor.inert = disabled;
        this.versions.inert = disabled;
    }

    private async load(read: (current: () => boolean) => Promise<void>): Promise<void> {
        const generation = ++this.generation;
        const current = () => generation === this.generation && !!this.root;
        this.status.textContent = t('discussionGroups.loading');
        try {await read(current); if (current()) this.status.textContent = '';}
        catch (error) {if (current()) this.status.textContent = errorMessage(error);}
    }
}

function summarize(group: DiscussionGroup): string {
    const {settings} = group;
    return [group.name, settings.rules, t(`room.speakingMode.${settings.speakingMode ?? 'handoff'}`),
        t(`room.conclusionPolicy.${settings.conclusionPolicy ?? 'any'}`), `${t('room.maxTurns')} ${settings.maxTurns}`,
        `${t('room.tokenBudget')} ${settings.tokenBudget / 1000}`,
        ...group.roles.map(role => `${role.displayName ?? role.alias} (@${role.alias})\n${role.instructions}`)].filter(Boolean).join('\n');
}

function errorMessage(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    if (code === 'ROOM_GROUP_CONFLICT') return t('discussionGroups.conflict');
    if (code === 'ROOM_GROUP_LIMIT') return t('discussionGroups.limit');
    if (code === 'ROOM_GROUP_VERSION_MISSING') return t('discussionGroups.missingVersion');
    if (code === 'ROOM_GROUP_INVALID' || code === 'ROOM_SETTINGS_INVALID' || code === 'ROOM_MEMBER_INVALID') return t('discussionGroups.invalid');
    return t('discussionGroups.error', {code: typeof code === 'string' && /^[A-Z_0-9]{1,80}$/.test(code) ? code : 'ROOM_FAILED'});
}
