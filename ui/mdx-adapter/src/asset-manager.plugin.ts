import type { MDxPlugin, MDxEditor, PluginContext, AssetConfigOptions } from '@nestos/mdxeditor';
import type { IFileSystem } from '@nestos/vfs-core';
import { ACTION_ICONS, createModuleLogger, randomUUID } from '@nestos/common';
import { Toast, type EditorFileAssets } from '@nestos/ui-common-adapter';
import { AssetManagerUI } from './asset-manager.ui';

export class AssetManagerPlugin implements MDxPlugin {
    name = 'ui:asset-manager';
    private ui?: AssetManagerUI;
    private disposed = false;
    constructor(private fs?: IFileSystem, private path: () => string | undefined = () => undefined,
        private assets?: IFileSystem, private options: AssetConfigOptions = {}, private fileAssets?: EditorFileAssets) {}
    install(context: PluginContext): void {
        const open = () => this.open(context.pluginManager.editorInstance as MDxEditor);
        context.registerTitleBarButton?.({ id: 'asset-manager', title: '附件管理', icon: ACTION_ICONS.attachment,
            location: 'right', onClick: open });
        context.registerCommand?.('openAssetManager', open);
    }
    private async open(editor: MDxEditor): Promise<void> {
        const path = this.path();
        if (this.fileAssets && path) {
            const assets = this.fileAssets;
            await this.show(new AssetManagerUI({
                list: signal => assets.list(path, signal),
                read: (name, signal) => assets.read(path, name, signal),
                remove: assets.remove && (names => assets.remove!(path, names)),
            }, editor, this.options));
            return;
        }
        const started = Date.now(), operationId = randomUUID();
        try { await this.openLocal(editor, path); }
        catch (error) {
            if (this.disposed) return;
            const code = (error as {code?: string})?.code;
            createModuleLogger('asset-manager').warn('asset.manager', {operationId, stage: 'open', result: 'failure', durationMs: Date.now() - started,
                code: code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'ASSET_DIRECTORY_FAILED'});
            Toast.error('读取附件目录失败');
        }
    }
    private async openLocal(editor: MDxEditor, path?: string): Promise<void> {
        const dir = this.assets ? '/' : this.fs && path ? await this.fs.meta.assets.getAssetDirPath(path) : null;
        if (this.disposed || path !== this.path()) return;
        if (!dir) { Toast.info('暂无附件'); return; }
        await this.show(new AssetManagerUI(this.assets ?? this.fs!, editor, this.options), dir);
    }
    private async show(ui: AssetManagerUI, dir?: string): Promise<void> {
        if (this.disposed) return;
        this.ui?.close();
        this.ui = ui;
        await ui.show(dir);
    }
    destroy(): void { this.disposed = true; this.ui?.close(); this.ui = undefined; }
}
