import { t, traceBoot, fileTypeIcon, type LocaleKey } from '@nestos/common';
import type { SettingsPort } from '@nestos/app-contracts/settings';
import type { IFileSystem } from '@nestos/vfs-core';
import { BaseSettingsEditor, type EditorFactory, type EditorOptions } from '@nestos/ui-common-adapter';
import { createVFSUI, fromVFS, type VFSUIShell } from '@nestos/vfs-ui';
import { createSystemFileInspector } from './system-fs/system-file-inspector';
import '@nestos/mdxeditor/style.css';

const defaultEditorFactory: EditorFactory = async (container, options) =>
    (await import('@nestos/mdx-adapter')).defaultEditorFactory(container, {...options, readOnly: true});

type Disconnect = () => void | Promise<void>;
export type FileBrowserConnector = (browser: VFSUIShell, fs: IFileSystem, container: HTMLElement, factory: EditorFactory) => Disconnect;

/** Read-only inspection of authorized workspace views and device descriptions. */
export class SystemFSExploreEditor extends BaseSettingsEditor<SettingsPort> {
    private inspector?: Awaited<ReturnType<typeof createSystemFileInspector>>;
    private browser?: VFSUIShell;
    private disconnect?: Disconnect;
    private mounting?: Promise<void>;
    private closing?: Promise<void>;

    constructor(container: HTMLElement, service: SettingsPort, options: EditorOptions, private readonly connectBrowser: FileBrowserConnector) {
        super(container, service, options);
    }

    render(): Promise<void> {
        if (this.closing) return Promise.resolve();
        return this.mounting ??= this.mount().catch(async error => {
            try { await this.release(); }
            catch (cleanup) { throw new AggregateError([error, cleanup], 'Inspector setup and cleanup failed'); }
            finally { this.mounting = undefined; }
            throw error;
        });
    }

    private async mount(): Promise<void> {
        const {sidebar, editor} = this.layout();
        const sources = await Promise.all(this.service.workspaces.map(async source => ({
            ...source, fs: await this.service.openWorkspace(source.name),
        })));
        if (this.closing) return;
        const devices = this.service.vfs.devices.list().map(id => this.service.vfs.devices.get(id));
        this.inspector = await createSystemFileInspector(sources, devices);
        if (this.closing) return;
        const {fs} = this.inspector;
        this.browser = createVFSUI({
            source: fromVFS(fs), readOnly: true, persistence: false, sessionListContainer: sidebar,
            title: 'Files', searchPlaceholder: 'Search files…',
            presentation: { translate: (key, params) => t(key as LocaleKey, params), trace: traceBoot, fileIcon: fileTypeIcon },
        }, fs);
        this.disconnect = this.connectBrowser(this.browser, fs, editor, defaultEditorFactory);
        await this.browser.start();
    }

    private layout() {
        this.container.innerHTML = `
            <div class="settings-page sfe-page">
                <div class="settings-page__header">
                    <div>
                        <h2 class="settings-page__title">System FS Explorer</h2>
                        <p class="settings-page__description">
                            Read-only view of configured workspace files and device descriptions.
                        </p>
                    </div>
                    <span class="sfe-badge">debug / read-only</span>
                </div>
                <div class="sfe-mount">
                    <div class="mm-layout">
                        <div class="mm-sidebar"></div>
                        <div class="mm-editor-area"></div>
                    </div>
                </div>
            </div>
        `;
        return {
            sidebar: this.container.querySelector<HTMLElement>('.mm-sidebar')!,
            editor: this.container.querySelector<HTMLElement>('.mm-editor-area')!,
        };
    }

    private async release(): Promise<void> {
        const {disconnect, browser, inspector} = this;
        this.disconnect = this.browser = this.inspector = undefined;
        try { await disconnect?.(); }
        finally {
            try { browser?.destroy(); }
            finally { await inspector?.dispose(); }
        }
    }

    destroy(): Promise<void> {
        return this.closing ??= this.close();
    }

    private async close(): Promise<void> {
        await this.mounting?.catch(() => {});
        try { await this.release(); }
        finally { await super.destroy(); }
    }
}
