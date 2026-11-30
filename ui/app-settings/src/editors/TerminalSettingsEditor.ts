import {RemoteTerminalSettings} from './remote-terminal-settings';
import {LocalTerminalSettings} from './local-terminal-settings';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import {FILE_BROWSER_ICONS, randomUUID, t} from '@nestos/common';
import {TerminalWidget} from '@nestos/terminal-ui';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import type {RemoteTerminals, ServerTerminals} from '@nestos/app-contracts/services';

interface TerminalPanel {
    render(): void | Promise<void>;
    setVisible(visible: boolean): void;
    destroy(): Promise<void>;
}
type PanelLabel = 'terminal.tab.bash' | 'terminal.tab.local' | 'terminal.tab.ssh';
const translate = (key: string) => t(key as Parameters<typeof t>[0]);

export class TerminalSettingsEditor extends BaseSettingsEditor<ServerTerminals | undefined> {
    private readonly body = document.createElement('div');
    private readonly tabs = document.createElement('div');
    private readonly panels: Array<{panel: TerminalPanel; root: HTMLElement; button: HTMLButtonElement; mounted: boolean}> = [];
    private releaseTitleBar?: () => void;
    private rendering?: Promise<void>;
    private closed = false;

    constructor(private readonly root: HTMLElement, service: ServerTerminals | undefined, options: EditorOptions, remote?: RemoteTerminals) {
        super(root, service, options);
        if (service || !remote) this.addPanel('terminal.tab.bash', node => new TerminalWidget(node, service, translate, service, randomUUID));
        if (service) this.addPanel('terminal.tab.local', node => new LocalTerminalSettings(node, service));
        if (remote) this.addPanel('terminal.tab.ssh', node => new RemoteTerminalSettings(node, remote));
    }

    render(): Promise<void> { return this.rendering ??= this.mount(); }

    private mount(): Promise<void> {
        const title = document.createElement('h1');
        title.textContent = t('terminal.title');
        this.body.className = 'settings-terminal';
        this.tabs.className = 'settings-terminal__tabs';
        this.tabs.hidden = this.panels.length < 2;
        this.tabs.setAttribute('role', 'tablist');
        this.tabs.setAttribute('aria-label', t('terminal.title'));
        this.tabs.onkeydown = event => this.navigateTabs(event);
        this.body.append(this.tabs, ...this.panels.map(item => item.root));
        this.root.replaceChildren(this.body);
        if (this.options.mountTitleBar) this.mountTitleBar();
        else this.body.prepend(title);
        return this.selectTab(0);
    }

    private addPanel(label: PanelLabel, create: (root: HTMLElement) => TerminalPanel): void {
        const root = document.createElement('div'), button = document.createElement('button');
        const index = this.panels.length, id = randomUUID();
        root.id = 'terminal-panel-' + id;
        root.className = 'settings-terminal__panel';
        root.setAttribute('role', 'tabpanel');
        root.setAttribute('aria-labelledby', 'terminal-tab-' + id);
        root.hidden = true;
        button.id = 'terminal-tab-' + id;
        button.type = 'button';
        button.textContent = t(label);
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', root.id);
        button.onclick = () => void this.selectTab(index);
        this.tabs.append(button);
        this.panels.push({panel: create(root), root, button, mounted: false});
    }

    private async selectTab(index: number): Promise<void> {
        if (this.closed) return;
        for (const [position, item] of this.panels.entries()) {
            const selected = position === index;
            item.root.hidden = !selected;
            item.button.tabIndex = selected ? 0 : -1;
            item.button.setAttribute('aria-selected', String(selected));
            item.panel.setVisible(selected);
        }
        const item = this.panels[index]!;
        if (!item.mounted) { item.mounted = true; await item.panel.render(); }
    }

    private navigateTabs(event: KeyboardEvent): void {
        const current = this.panels.findIndex(item => item.button === event.target);
        if (current < 0) return;
        const total = this.panels.length;
        const next = {ArrowLeft: (current + total - 1) % total, ArrowRight: (current + 1) % total, Home: 0, End: total - 1}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        this.panels[next]?.button.focus();
        void this.selectTab(next);
    }

    private mountTitleBar(): void {
        const menu = document.createElement('details'), summary = document.createElement('summary');
        const menuBody = document.createElement('div');
        menu.className = 'settings-terminal-menu';
        summary.innerHTML = FILE_BROWSER_ICONS.more;
        summary.setAttribute('aria-label', t('editor.moreActions'));
        menu.append(summary, menuBody);
        this.releaseTitleBar = this.options.mountTitleBar?.(this.body, {menu, menuBody});
    }

    async destroy(): Promise<void> {
        this.closed = true;
        this.releaseTitleBar?.();
        try { await Promise.all(this.panels.map(item => item.panel.destroy())); }
        finally { await super.destroy(); }
    }
}
