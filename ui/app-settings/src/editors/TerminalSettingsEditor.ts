import {RemoteTerminalSettings} from './remote-terminal-settings';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import {FILE_BROWSER_ICONS, randomUUID, t} from '@nestos/common';
import {TerminalWidget} from '@nestos/terminal-ui';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import type {RemoteTerminals, ServerTerminals} from '@nestos/app-contracts/services';

export class TerminalSettingsEditor extends BaseSettingsEditor<ServerTerminals | undefined> {
    private readonly widget?: TerminalWidget;
    private readonly remote?: RemoteTerminalSettings;
    private releaseTitleBar?: () => void;
    constructor(private readonly root: HTMLElement, service: ServerTerminals | undefined, options: EditorOptions, remote?: RemoteTerminals) {
        super(root, service, options);
        if (remote) this.remote = new RemoteTerminalSettings(root, remote);
        else this.widget = new TerminalWidget(root, service, key => t(key as Parameters<typeof t>[0]), service, randomUUID);
    }
    async render(): Promise<void> {
        this.releaseTitleBar?.();
        if (this.remote) { await this.remote.render(); return; }
        const rendering = this.widget!.render();
        const mount = this.options.mountTitleBar;
        const body = this.root.querySelector<HTMLElement>('.terminal-widget');
        if (mount && body) {
            const menu = document.createElement('details'), summary = document.createElement('summary');
            const menuBody = document.createElement('div');
            menu.className = 'settings-terminal-menu';
            summary.innerHTML = FILE_BROWSER_ICONS.more;
            summary.setAttribute('aria-label', t('editor.moreActions'));
            menu.append(summary, menuBody);
            this.releaseTitleBar = mount(body, {menu, menuBody});
            body.querySelector('.terminal-widget__title')?.remove();
        }
        await rendering;
    }
    async destroy(): Promise<void> {
        this.releaseTitleBar?.();
        try { await (this.remote?.destroy() ?? this.widget?.destroy()); } finally { await super.destroy(); }
    }
}
