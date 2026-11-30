export interface SavedCommand {id: string; name: string; command: string}
export interface CommandStore {
    listCommands(): Promise<SavedCommand[]>;
    saveCommand(command: SavedCommand): Promise<void>;
    deleteCommand(id: string): Promise<void>;
    listHistory(): Promise<string[]>;
}
export type SavedCommandCatalog = Pick<CommandStore, 'listCommands' | 'saveCommand' | 'deleteCommand'>;

export class CommandPanel {
    private readonly menu = document.createElement('details');
    private readonly shortcuts = document.createElement('div');
    private readonly dialog = document.createElement('dialog');
    private readonly rows = document.createElement('div');
    private readonly form = document.createElement('form');
    private readonly name = document.createElement('input');
    private readonly command = document.createElement('textarea');
    private readonly status = document.createElement('p');
    private readonly menuStatus = document.createElement('p');
    private commands: SavedCommand[] = [];
    private editing?: string;
    private busy = false;
    private active = false;
    private destroyed = false;
    private load?: Promise<void>;
    private revision = 0;
    private origin?: HTMLElement;

    constructor(root: HTMLElement, dialogHost: HTMLElement, private readonly store: SavedCommandCatalog,
        private readonly t: (key: string) => string, private readonly newId: () => string,
        private readonly run: (command: string) => void) {
        this.menu.className = 'terminal-widget__command-menu';
        const summary = document.createElement('summary'); summary.className = 'terminal-widget__menu-item';
        summary.textContent = t('terminal.commands');
        this.shortcuts.className = 'terminal-widget__command-list';
        this.menuStatus.setAttribute('role', 'status');
        this.menu.append(summary, this.shortcuts);
        this.menu.ontoggle = () => {if (this.menu.open) void this.refresh();};
        root.prepend(this.menu);
        this.createEditor(dialogHost);
        this.renderMenu();
    }

    private button(label: string, action: () => void, className = 'terminal-widget__button'): HTMLButtonElement {
        const button = document.createElement('button'); button.type = 'button'; button.className = className;
        button.textContent = label; button.onclick = action; return button;
    }

    private async refresh(): Promise<void> {
        if (this.destroyed) return;
        if (this.load) return this.load;
        const revision = this.revision;
        this.load = this.store.listCommands().then(commands => {
            if (this.destroyed || revision !== this.revision) return;
            this.commands = commands; this.menuStatus.textContent = '';
            this.renderMenu(); this.renderRows();
        }).catch(error => {
            if (!this.destroyed && revision === this.revision) this.menuStatus.textContent = this.message(error);
        }).finally(() => {this.load = undefined;});
        return this.load;
    }

    private renderMenu(): void {
        const edit = this.button(this.t('terminal.edit'), () => this.openEditor(), 'terminal-widget__menu-item');
        const commands = this.commands.map(row => {
            const button = this.button(row.name, () => {
                if (!this.active) return;
                this.closeMenu()?.focus({preventScroll: true});
                this.run(row.command);
            }, 'terminal-widget__menu-item terminal-widget__command-run');
            button.title = row.name;
            button.disabled = !this.active;
            return button;
        });
        this.shortcuts.replaceChildren(edit, this.menuStatus, ...commands);
    }

    private closeMenu(): HTMLElement | undefined {
        const more = this.menu.parentElement?.closest('details');
        this.menu.open = false;
        if (more) more.open = false;
        return more?.querySelector('summary') ?? this.menu.querySelector('summary') ?? undefined;
    }

    private createEditor(host: HTMLElement): void {
        this.dialog.className = 'terminal-widget__commands';
        this.dialog.setAttribute('aria-label', this.t('terminal.editCommands'));
        const toolbar = document.createElement('div'); toolbar.className = 'terminal-widget__command-toolbar';
        const title = document.createElement('strong'); title.textContent = this.t('terminal.editCommands');
        toolbar.append(title, this.button(this.t('terminal.dismiss'), () => this.hide(true)));
        this.rows.className = 'terminal-widget__command-rows';
        this.status.setAttribute('role', 'status');
        this.name.required = this.command.required = true;
        this.name.maxLength = 120; this.command.maxLength = 16384;
        this.name.placeholder = this.t('terminal.commandName'); this.command.placeholder = this.t('terminal.commandText');
        this.name.setAttribute('aria-label', this.name.placeholder); this.command.setAttribute('aria-label', this.command.placeholder);
        const save = document.createElement('button'); save.className = 'terminal-widget__button';
        save.type = 'submit'; save.textContent = this.t('terminal.save');
        this.form.append(this.name, this.command, save, this.button(this.t('terminal.newCommand'), () => this.edit()));
        this.form.onsubmit = event => {event.preventDefault(); void this.save();};
        this.dialog.oncancel = event => {event.preventDefault(); this.hide(true);};
        this.dialog.onkeydown = event => {if (event.key === 'Escape') event.stopPropagation();};
        this.dialog.append(toolbar, this.rows, this.status, this.form);
        host.append(this.dialog);
    }

    private openEditor(): void {
        if (this.dialog.open) return;
        this.origin = this.closeMenu();
        this.edit(); this.renderRows();
        this.dialog.showModal();
    }

    private renderRows(): void {
        this.rows.replaceChildren(...this.commands.map(row => {
            const line = document.createElement('div'), label = document.createElement('span');
            label.textContent = label.title = row.name;
            line.append(label, this.button(this.t('terminal.edit'), () => this.edit(row)),
                this.button(this.t('terminal.delete'), () => void this.remove(row.id)));
            return line;
        }));
        this.updateBusy();
    }

    private edit(row?: SavedCommand): void {
        if (this.busy) return;
        this.editing = row?.id;
        this.name.value = row?.name ?? ''; this.command.value = row?.command ?? '';
        this.status.textContent = '';
    }

    private async save(): Promise<void> {
        if (this.busy) return;
        const item = {id: this.editing ??= this.newId(), name: this.name.value, command: this.command.value};
        await this.mutate(async () => {
            await this.store.saveCommand(item);
            const index = this.commands.findIndex(row => row.id === item.id);
            if (index >= 0) this.commands[index] = item;
            else this.commands.push(item);
        }, true);
    }

    private async remove(id: string): Promise<void> {
        await this.mutate(async () => {
            await this.store.deleteCommand(id);
            this.commands = this.commands.filter(row => row.id !== id);
        }, id === this.editing);
    }

    private async mutate(work: () => Promise<void>, resetForm: boolean): Promise<void> {
        if (this.busy) return;
        this.busy = true; this.updateBusy(); this.status.textContent = '';
        try {
            await work();
            if (this.destroyed) return;
            this.revision++;
            this.renderMenu(); this.renderRows();
            this.busy = false;
            if (resetForm) this.edit();
        } catch (error) {if (!this.destroyed) this.status.textContent = this.message(error);}
        finally {this.busy = false; this.updateBusy();}
    }

    private updateBusy(): void {
        for (const control of this.dialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>('input, textarea, button')) {
            control.disabled = this.busy;
        }
    }

    private message(error: unknown): string {return error instanceof Error ? error.message : this.t('terminal.failed');}

    setActive(active: boolean): void {
        this.active = active;
        this.shortcuts.querySelectorAll<HTMLButtonElement>('.terminal-widget__command-run').forEach(button => {button.disabled = !active;});
    }

    hide(restoreFocus = false): void {
        if (!this.dialog.open || (this.busy && restoreFocus)) return;
        this.dialog.close(); if (restoreFocus) this.origin?.focus({preventScroll: true});
        this.origin = undefined;
    }

    destroy(): void {this.destroyed = true; this.hide(); this.menu.remove(); this.dialog.remove();}
}
