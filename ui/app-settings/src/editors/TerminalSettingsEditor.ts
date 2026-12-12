import {MOBILE_NAVIGATION_QUERY, retainTitleBarNodes} from '@nestos/ui-common';
import {RemoteTerminalSettings} from './remote-terminal-settings';
import {LocalTerminalSettings} from './local-terminal-settings';
import {createTerminalDictation} from './terminal-dictation';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import {ACTION_ICONS, CHAT_ICONS, FILE_BROWSER_ICONS, PROJECT_ACTION_ICONS, randomUUID, t} from '@nestos/common';
import {TerminalWidget, type TerminalToolbarHost, type TerminalWidgetOptions} from '@nestos/terminal-ui';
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
    private readonly menu = document.createElement('details');
    private readonly menuBody = document.createElement('div');
    private readonly menuWindowActions = document.createElement('div');
    private readonly menuSlot = document.createElement('div');
    private readonly panels: Array<{label: PanelLabel; panel: TerminalPanel; root: HTMLElement; mounted: boolean}> = [];
    private releaseTitleBar?: () => void;
    private rendering?: Promise<void>;
    private closed = false;

    constructor(private readonly root: HTMLElement, service: ServerTerminals | undefined, options: EditorOptions,
        remote?: RemoteTerminals, reportScroll?: TerminalWidgetOptions['reportScroll']) {
        super(root, service, options);
        const toolbarHost: TerminalToolbarHost = {statusSlot: this.statusSlot, actionsSlot: this.actionsSlot, menuSlot: this.menuSlot,
            dockControls: bar => this.dockControls(bar),
            keypadIcon: ACTION_ICONS.keypad, hostResizesViewport: !!options.mountTitleBar,
            keyboardIcon: ACTION_ICONS.keyboard, copyIcon: CHAT_ICONS.copy,
            searchIcon: CHAT_ICONS.search, reconnectIcon: FILE_BROWSER_ICONS.refresh, infoIcon: ACTION_ICONS.info,
            rememberInputIcon: PROJECT_ACTION_ICONS.archive};
        const common = {toolbarHost, createDictation: createTerminalDictation};
        if (service || !remote) this.addPanel('terminal.tab.bash', node => new TerminalWidget(node, service, translate, service, randomUUID, common));
        if (service) this.addPanel('terminal.tab.local', node => new LocalTerminalSettings(node, service, {...common, reportScroll}));
        if (remote) this.addPanel('terminal.tab.ssh', node => new RemoteTerminalSettings(node, remote, {...common, reportScroll}));
    }

    render(): Promise<void> { return this.rendering ??= this.mount(); }

    private mount(): Promise<void> {
        this.body.id = 'terminal';
        this.body.className = 'settings-terminal';
        this.lead.className = 'settings-terminal__lead';
        this.modePicker.className = 'settings-terminal__mode';
        this.modePicker.setAttribute('aria-label', t('terminal.title'));
        this.modePicker.hidden = this.panels.length < 2;
        this.modePicker.onchange = () => void this.selectTab(Number(this.modePicker.value), true);
        this.statusSlot.className = 'settings-terminal__status-slot';
        this.actionsSlot.className = 'settings-terminal__actions-slot';
        this.initializeMenu();
        this.lead.replaceChildren(this.modePicker, this.statusSlot);
        this.body.replaceChildren(...this.panels.map(item => item.root));
        this.root.replaceChildren(this.body);
        if (this.options.mountTitleBar) this.mountTitleBar();
        else this.mountFallbackHeader();
        const remembered = readLastMode();
        const initial = this.panels.findIndex(item => item.label === remembered);
        return this.selectTab(initial >= 0 ? initial : 0, false);
    }

    private initializeMenu(): void {
        const summary = document.createElement('summary');
        summary.setAttribute('aria-label', t('terminal.more'));
        summary.innerHTML = FILE_BROWSER_ICONS.more;
        summary.className = 'terminal-widget__button';
        this.menu.className = 'terminal-widget__more';
        this.menuBody.className = 'terminal-widget__menu';
        this.menuWindowActions.className = 'settings-terminal__window-actions';
        this.menuBody.append(this.menuWindowActions, this.menuSlot);
        this.menu.append(summary, this.menuBody);
    }

    private dockControls(bar: HTMLElement): () => void {
        const media = window.matchMedia?.(MOBILE_NAVIGATION_QUERY + ', (pointer: coarse) and (max-height: 520px)');
        let restore: (() => void) | undefined;
        const update = () => {
            if (media?.matches) restore ??= this.moveControls(bar);
            else { restore?.(); restore = undefined; }
        };
        update();
        media?.addEventListener?.('change', update);
        return () => { media?.removeEventListener?.('change', update); restore?.(); };
    }

    private moveControls(bar: HTMLElement): () => void {
        const back = this.body.querySelector<HTMLElement>(':scope > .ui-content-titlebar > .workbench-content-back');
        const navigation = document.createElement('div');
        navigation.className = 'settings-terminal__navigation';
        const nodes = back ? [back, this.lead] : [this.lead];
        const restore = retainTitleBarNodes([...nodes, this.actionsSlot, this.menu]);
        this.menu.open = false;
        navigation.append(...nodes);
        navigation.onclick = event => {
            if ((event.target as Element).closest('button')) this.menu.open = false;
        };
        navigation.onchange = () => { this.menu.open = false; };
        this.menuBody.prepend(navigation);
        bar.append(this.actionsSlot, this.menu);
        this.body.classList.add('settings-terminal--docked');
        bar.dataset.docked = 'true';
        return () => {
            this.menu.open = false;
            this.body.classList.remove('settings-terminal--docked');
            delete bar.dataset.docked;
            restore();
            navigation.remove();
        };
    }

    private mountFallbackHeader(): void {
        const header = document.createElement('div');
        header.className = 'settings-terminal__header';
        header.append(this.lead, this.actionsSlot, this.menu);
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
        this.menuSlot.replaceChildren();
        this.menu.open = false;
        for (const [position, item] of this.panels.entries()) {
            if (position === index) continue;
            item.root.hidden = true;
            item.panel.setVisible(false);
        }
        // Return shared controls before another panel takes ownership.
        const item = this.panels[index]!;
        item.root.hidden = false;
        item.panel.setVisible(true);
        if (!item.mounted) { item.mounted = true; await item.panel.render(); }
    }

    private mountTitleBar(): void {
        this.releaseTitleBar = this.options.mountTitleBar?.(this.body, {
            title: this.lead,
            trailing: [this.actionsSlot],
            menu: this.menu,
            menuBody: this.menuWindowActions,
        }, {inlineWindowControls: true});
    }

    async destroy(): Promise<void> {
        this.closed = true;
        try { await Promise.all(this.panels.map(item => item.panel.destroy())); }
        finally { this.releaseTitleBar?.(); await super.destroy(); }
    }
}
