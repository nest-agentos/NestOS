import {RemoteTerminalSettings} from './remote-terminal-settings';
import {LocalTerminalSettings} from './local-terminal-settings';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import {FILE_BROWSER_ICONS, randomUUID, t} from '@nestos/common';
import {TerminalWidget, type TerminalToolbarHost} from '@nestos/terminal-ui';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import type {RemoteTerminals, ServerTerminals} from '@nestos/app-contracts/services';

interface TerminalPanel {
    render(): void | Promise<void>;
    setVisible(visible: boolean): void;
    destroy(): Promise<void>;
}
type PanelLabel = 'terminal.tab.bash' | 'terminal.tab.local' | 'terminal.tab.ssh';
const translate = (key: string) => t(key as Parameters<typeof t>[0]);
const LAST_MODE_KEY = 'nestos.terminal.mode';

function readLastMode(): string {
    try { return globalThis.localStorage?.getItem(LAST_MODE_KEY) ?? ''; }
    catch { return ''; }
}

function writeLastMode(label: PanelLabel): void {
    try { globalThis.localStorage?.setItem(LAST_MODE_KEY, label); }
    catch { /* ignore storage restrictions */ }
}

export class TerminalSettingsEditor extends BaseSettingsEditor<ServerTerminals | undefined> {
    private readonly body = document.createElement('div');
    private readonly lead = document.createElement('div');
    private readonly modePicker = document.createElement('select');
    private readonly statusSlot = document.createElement('div');
    private readonly actionsSlot = document.createElement('div');
    private readonly restoreBtn = document.createElement('button');
    private readonly toolbarHost: TerminalToolbarHost;
    private readonly panels: Array<{label: PanelLabel; panel: TerminalPanel; root: HTMLElement; mounted: boolean}> = [];
    private releaseTitleBar?: () => void;
    private maximizedObserver?: MutationObserver;
    private rendering?: Promise<void>;
    private closed = false;

    constructor(private readonly root: HTMLElement, service: ServerTerminals | undefined, options: EditorOptions, remote?: RemoteTerminals) {
        super(root, service, options);
        this.toolbarHost = {statusSlot: this.statusSlot, actionsSlot: this.actionsSlot};
        if (service || !remote) this.addPanel('terminal.tab.bash', node => new TerminalWidget(node, service, translate, service, randomUUID, {toolbarHost: this.toolbarHost}));
        if (service) this.addPanel('terminal.tab.local', node => new LocalTerminalSettings(node, service, this.toolbarHost));
        if (remote) this.addPanel('terminal.tab.ssh', node => new RemoteTerminalSettings(node, remote, this.toolbarHost));
    }

    render(): Promise<void> { return this.rendering ??= this.mount(); }

    private mount(): Promise<void> {
        this.body.className = 'settings-terminal';
        this.lead.className = 'settings-terminal__lead';
        this.modePicker.className = 'settings-terminal__mode';
        this.modePicker.setAttribute('aria-label', t('terminal.title'));
        this.modePicker.hidden = this.panels.length < 2;
        this.modePicker.onchange = () => void this.selectTab(Number(this.modePicker.value), true);
        this.statusSlot.className = 'settings-terminal__status-slot';
        this.actionsSlot.className = 'settings-terminal__actions-slot';
        this.lead.replaceChildren(this.modePicker, this.statusSlot);
        this.body.replaceChildren(...this.panels.map(item => item.root));
        this.root.replaceChildren(this.body);
        if (this.options.mountTitleBar) this.mountTitleBar();
        else this.mountFallbackHeader();
        const remembered = readLastMode();
        const initial = this.panels.findIndex(item => item.label === remembered);
        return this.selectTab(initial >= 0 ? initial : 0, false);
    }

    private mountFallbackHeader(): void {
        const header = document.createElement('div');
        header.className = 'settings-terminal__header';
        header.append(this.lead, this.actionsSlot);
        this.body.prepend(header);
    }

    private addPanel(label: PanelLabel, create: (root: HTMLElement) => TerminalPanel): void {
        const root = document.createElement('div');
        const index = this.panels.length, id = randomUUID();
        root.id = 'terminal-panel-' + id;
        root.className = 'settings-terminal__panel';
        root.setAttribute('role', 'tabpanel');
        root.hidden = true;
        this.modePicker.add(new Option(t(label), String(index)));
        this.panels.push({label, panel: create(root), root, mounted: false});
    }

    private async selectTab(index: number, persist = false): Promise<void> {
        if (this.closed || index < 0 || index >= this.panels.length) return;
        this.modePicker.value = String(index);
        if (persist) writeLastMode(this.panels[index]!.label);
        this.statusSlot.replaceChildren();
        this.actionsSlot.replaceChildren();
        for (const [position, item] of this.panels.entries()) {
            const selected = position === index;
            item.root.hidden = !selected;
            item.panel.setVisible(selected);
        }
        const item = this.panels[index]!;
        if (!item.mounted) { item.mounted = true; await item.panel.render(); }
    }

    private mountTitleBar(): void {
        const menu = document.createElement('details'), summary = document.createElement('summary');
        const menuBody = document.createElement('div');
        menu.className = 'settings-terminal-pin';
        menu.open = true;
        menu.addEventListener('toggle', () => { if (!menu.open) menu.open = true; });
        summary.hidden = true;
        menu.append(summary, menuBody);
        this.restoreBtn.type = 'button';
        this.restoreBtn.className = 'settings-terminal__restore';
        this.restoreBtn.innerHTML = FILE_BROWSER_ICONS.restore;
        this.restoreBtn.setAttribute('aria-label', t('workbench.restore'));
        this.restoreBtn.title = t('workbench.restore');
        this.restoreBtn.hidden = true;
        this.restoreBtn.onclick = () => {
            this.body.closest('.workbench-tabs')?.querySelector<HTMLButtonElement>(':scope > .workbench-tabs__restore')?.click();
        };
        this.releaseTitleBar = this.options.mountTitleBar?.(this.body, {
            title: this.lead,
            trailing: [this.actionsSlot, this.restoreBtn],
            menu,
            menuBody,
        });
        this.observeWorkbenchMaximized();
    }

    private observeWorkbenchMaximized(): void {
        this.maximizedObserver?.disconnect();
        const workbench = this.body.closest<HTMLElement>('.workbench-tabs');
        if (!workbench) return;
        const sync = () => { this.restoreBtn.hidden = workbench.dataset.maximized !== 'true'; };
        sync();
        this.maximizedObserver = new MutationObserver(sync);
        this.maximizedObserver.observe(workbench, {attributes: true, attributeFilter: ['data-maximized']});
    }

    async destroy(): Promise<void> {
        this.closed = true;
        this.maximizedObserver?.disconnect();
        this.releaseTitleBar?.();
        try { await Promise.all(this.panels.map(item => item.panel.destroy())); }
        finally { await super.destroy(); }
    }
}
