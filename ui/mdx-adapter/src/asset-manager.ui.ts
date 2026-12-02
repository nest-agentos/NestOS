import {formatCalendarDate} from '@nestos/ui-common';
import {createModuleLogger, fileTypeIcon, randomUUID} from '@nestos/common';
/**
 * @file mdx/plugins/ui/asset-manager.ui.ts
 * @desc 独立的资源管理器 UI 类，不绑定 MDxPlugin 上下文
 */
import { Toast, type EditorFileAsset } from '@nestos/ui-common-adapter';
import { guessMimeType, pathUtils, type IFileSystem } from '@nestos/vfs-core';
import type { MDxEditor } from '@nestos/mdxeditor';
import {
    isAssetVisible,
    generateAssetPath,
    extractFilenameFromPath,
    AssetConfigOptions
} from '@nestos/mdxeditor';

interface AssetDisplayItem {
    node: EditorFileAsset;
    isUsed: boolean;
}

interface AssetManagerSource {
    list(signal?: AbortSignal): Promise<readonly EditorFileAsset[]>;
    read(name: string, signal?: AbortSignal): Promise<ArrayBuffer | null>;
    remove?(names: readonly string[]): Promise<void>;
}

const log = createModuleLogger('asset-manager');

function reportFailure(stage: string, operationId: string, started: number, error: unknown): string {
    const details = error as {code?: unknown; requestId?: unknown; operationId?: unknown; outcome?: unknown} | undefined;
    const raw = details?.code;
    const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'ASSET_OPERATION_FAILED';
    const safeId = (id: unknown) => typeof id === 'string' && /^[a-f0-9-]{32,36}$/i.test(id) ? id : undefined;
    log.warn('asset.manager', {operationId: safeId(details?.operationId) ?? operationId, requestId: safeId(details?.requestId),
        stage, result: 'failure', code, durationMs: Date.now() - started});
    if (details?.outcome === 'unknown' && stage === 'remove') return '删除结果暂未确认，请重新打开附件管理核对';
    if (code === 'ENOENT' || code === 'NOT_FOUND') return '附件已不存在';
    if (['EACCES', 'EROFS', 'FORBIDDEN', 'AUTH_REQUIRED'].includes(code)) return '当前权限不允许此操作';
    if (['CONNECTION_LOST', 'HTTP_CONNECTION_LOST', 'DEADLINE_EXCEEDED', 'UNAVAILABLE'].includes(code)) return '连接暂不可用，请重试';
    return '';
}

function localAssetSource(fs: IFileSystem, dir: string): AssetManagerSource {
    const path = (name: string) => pathUtils.join(dir, name);
    return {
        list: async signal => (await fs.driver.getChildren(dir, {includeAssetDirs: true, signal}))
            .filter(node => node.type === 'file'),
        read: (name, signal) => fs.driver.readContent(path(name), {encoding: 'binary', signal}),
        remove: async names => {await fs.driver.delete(names.map(path));},
    };
}

export class AssetManagerUI {
    private objectUrls: string[] = [];
    private overlay: HTMLElement | null = null;
    private listContainer!: HTMLElement;
    private statsEl!: HTMLElement;
    private cleanBtn!: HTMLElement;
    private source?: AssetManagerSource;
    private listing?: AbortController;
    private previewObserver?: IntersectionObserver;
    private removing = false;
    private escHandler: ((event: KeyboardEvent) => void) | null = null;

    constructor(
        private storage: IFileSystem | AssetManagerSource,
        private editor: MDxEditor | null,
        private options: AssetConfigOptions = {}
    ) { }

    public async show(assetDirPath?: string): Promise<void> {
        this.close();
        this.source = 'driver' in this.storage ? localAssetSource(this.storage, assetDirPath ?? '/') : this.storage;
        this.createModalStructure();
        document.body.appendChild(this.overlay!);
        await this.refreshAssetList();
    }

    public close(): void {
        this.stopListing();
        if (this.overlay?.parentNode) {
            this.overlay.parentNode.removeChild(this.overlay);
        }
        this.overlay = null;
        this.source = undefined;
        if (this.escHandler) document.removeEventListener('keydown', this.escHandler);
        this.escHandler = null;
    }

    private async refreshAssetList(): Promise<void> {
        if (!this.overlay || !this.source) return;
        this.stopListing();
        const listing = this.listing = new AbortController();
        this.listContainer.innerHTML = '<div class="mdx-empty-state">加载中...</div>';
        this.updateToolbar(0, 0, () => {});
        const started = Date.now(), operationId = randomUUID();
        try {
            const files = await this.source.list(listing.signal);
            if (listing.signal.aborted) return;
            this.renderAssets(files, listing.signal);
            log.info('asset.manager', {operationId, stage: 'list', result: 'success', durationMs: Date.now() - started, count: files.length});
        } catch (error) {
            if (listing.signal.aborted) return;
            const message = reportFailure('list', operationId, started, error);
            this.listContainer.innerHTML = '<div class="mdx-empty-state"></div>';
            this.listContainer.firstElementChild!.textContent = message || '读取附件列表失败，请重新打开附件管理';
        }
    }

    private renderAssets(files: readonly EditorFileAsset[], signal: AbortSignal): void {
        const assetFiles = files.filter(file => isAssetVisible(file.name, this.options.viewFilter));
        if (assetFiles.length === 0) {
            this.listContainer.innerHTML = '<div class="mdx-empty-state">暂无附件</div>';
            this.updateToolbar(0, 0, () => { });
            return;
        }

        const used = this.extractReferencedFilenames(this.editor?.getText() ?? '');
        const items = assetFiles.map(node => ({node, isUsed: used.has(node.name)}));
        this.renderList(items, signal);
        const unused = items.filter(item => !item.isUsed);
        this.updateToolbar(items.length, unused.length, () => { void this.handleBatchDelete(unused); });
    }

    private stopListing(): void {
        this.listing?.abort();
        this.listing = undefined;
        this.previewObserver?.disconnect();
        this.previewObserver = undefined;
        this.revokeObjectUrls();
    }

    /**
     * 从内容中提取所有引用的文件名
     * 改进版：更精确的正则匹配
     */
    private extractReferencedFilenames(content: string): Set<string> {
        const filenames = new Set<string>();

        // 1. 匹配裸 @asset/path/filename（Markdown 链接由下一步完整解析）
        const assetRegex = /(?<!<)@asset\/([^\s)"'>]+)/g;
        let match;
        while ((match = assetRegex.exec(content)) !== null) {
            this.addReferencedPath(`@asset/${match[1]}`, filenames);
        }

        // 2. 匹配 Markdown 链接语法 [text](path)
        // 支持普通 destination 以及含空格的 <destination>。
        const linkRegex = /\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g;
        while ((match = linkRegex.exec(content)) !== null) {
            this.addReferencedPath(match[1] || match[2], filenames);
        }

        // 3. 匹配 HTML src/href 属性
        const htmlAttrRegex = /(?:src|href)=["']([^"']+)["']/g;
        while ((match = htmlAttrRegex.exec(content)) !== null) {
            this.addReferencedPath(match[1], filenames);
        }

        return filenames;
    }

    private addReferencedPath(path: string, filenames: Set<string>): void {
        if (this.shouldSkipPath(path)) return;
        const filename = extractFilenameFromPath(path);
        if (filename && !filename.startsWith('#')) filenames.add(filename);
    }

    /**
     * 判断路径是否应该跳过（不作为资源引用处理）
     */
    private shouldSkipPath(path: string): boolean {
        return (
            path.startsWith('http://') ||
            path.startsWith('https://') ||
            path.startsWith('data:') ||
            path.startsWith('mailto:') ||
            path.startsWith('tel:') ||
            path.startsWith('javascript:') ||
            path.startsWith('#')
        );
    }

    private async loadPreview(image: HTMLImageElement, signal: AbortSignal): Promise<void> {
        if (signal.aborted || !this.source) return;
        const started = Date.now(), operationId = randomUUID();
        const name = image.alt;
        try {
            const buffer = await this.source.read(name, signal);
            if (!buffer || signal.aborted) return;
            const url = URL.createObjectURL(new Blob([buffer], {type: guessMimeType(name)}));
            this.objectUrls.push(url);
            image.src = url;
        } catch (error) {
            if (!signal.aborted) reportFailure('preview', operationId, started, error);
        }
    }

    private observePreviews(signal: AbortSignal): void {
        const images = this.listContainer.querySelectorAll<HTMLImageElement>('[data-asset-preview]');
        if (typeof IntersectionObserver !== 'function') {
            images.forEach(image => { void this.loadPreview(image, signal); });
            return;
        }
        const observer = this.previewObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                void this.loadPreview(entry.target as HTMLImageElement, signal);
            }
        }, {root: this.listContainer});
        images.forEach(image => observer.observe(image));
    }

    private updateToolbar(total: number, unused: number, onClean: () => void): void {
        if (!this.statsEl || !this.cleanBtn) return;

        this.statsEl.textContent = `共 ${total} 个附件，${unused} 个未引用`;

        if (unused > 0 && this.source?.remove) {
            this.cleanBtn.style.display = 'inline-block';
            this.cleanBtn.textContent = `清理 ${unused} 个未引用`;
            this.cleanBtn.onclick = onClean;
        } else {
            this.cleanBtn.style.display = 'none';
        }
    }

    private renderList(items: AssetDisplayItem[], signal: AbortSignal): void {
        if (!this.listContainer) return;
        this.listContainer.innerHTML = '';

        // 排序: 未引用优先，然后按时间倒序
        items.sort((a, b) => {
            if (a.isUsed !== b.isUsed) return a.isUsed ? 1 : -1;
            return b.node.createdAt - a.node.createdAt;
        });

        const fragment = document.createDocumentFragment();

        items.forEach(item => {
            const li = this.createAssetItem(item);
            fragment.appendChild(li);
        });

        this.listContainer.appendChild(fragment);
        this.observePreviews(signal);
    }

    private createAssetItem(item: AssetDisplayItem): HTMLLIElement {
        const li = document.createElement('li');
        li.className = 'mdx-asset-item';

        // 缩略图
        const thumb = document.createElement('img');
        thumb.className = 'mdx-asset-thumb';
        thumb.src = 'data:image/svg+xml,' + encodeURIComponent(fileTypeIcon(item.node.name));
        thumb.alt = item.node.name;
        if (this.isPreviewableImage(item.node.name)) thumb.dataset.assetPreview = '';

        // 操作按钮
        const actions = this.createActionButtons(item);

        li.append(thumb, this.createAssetInfo(item), actions);
        return li;
    }

    private createAssetInfo(item: AssetDisplayItem): HTMLDivElement {
        const info = document.createElement('div');
        info.className = 'mdx-asset-info';

        const name = document.createElement('div');
        name.className = 'mdx-asset-name';
        name.title = item.node.name;
        name.textContent = item.node.name;

        const meta = document.createElement('div');
        meta.className = 'mdx-asset-meta';
        const badge = document.createElement('span');
        badge.className = `mdx-asset-badge ${item.isUsed ? 'used' : 'unused'}`;
        badge.textContent = item.isUsed ? '已引用' : '未引用';
        meta.append(badge);
        if (item.node.size !== undefined) meta.append(this.createTextSpan(this.formatFileSize(item.node.size)));
        if (item.node.createdAt > 0) meta.append(this.createTextSpan(formatCalendarDate(new Date(item.node.createdAt))));
        info.append(name, meta);
        return info;
    }

    private createTextSpan(text: string): HTMLSpanElement {
        const span = document.createElement('span');
        span.textContent = text;
        return span;
    }

    private createActionButtons(item: AssetDisplayItem): HTMLDivElement {
        const actions = document.createElement('div');
        actions.className = 'mdx-asset-actions';

        // 插入按钮
        const insertBtn = this.createButton('插入', 'primary', () => {
            const path = generateAssetPath(item.node.name);
            const destination = /[\s()]/.test(path) ? `<${path}>` : path;
            const label = item.node.name.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
            const text = this.isPreviewableImage(item.node.name)
                ? `![${label}](${destination})`
                : `[${label}](${destination})`;
            this.insertText(text);
            this.close();
        });

        // 下载按钮
        const downloadBtn = this.createButton('下载', 'default', () => {
            this.handleDownload(item.node);
        });

        actions.append(insertBtn, downloadBtn);
        if (this.source?.remove) actions.append(this.createButton('删除', 'danger', () => {
            const message = item.isUsed ? `文件 "${item.node.name}" 正在被引用，删除将导致文档内容缺失。\n\n确定要删除吗？` : undefined;
            void this.removeAssets([item.node.name], message);
        }));
        return actions;
    }

    private createButton(
        text: string,
        type: 'primary' | 'default' | 'danger',
        onClick: () => void
    ): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mdx-btn mdx-btn--${type}`;
        btn.textContent = text;
        btn.onclick = onClick;
        return btn;
    }

    private async handleDownload(node: EditorFileAsset): Promise<void> {
        const signal = this.listing?.signal;
        const started = Date.now(), operationId = randomUUID();
        try {
            const content = await this.source?.read(node.name, signal);
            if (signal?.aborted) return;
            if (!content) {
                Toast.error('附件已不存在');
                return;
            }

            const mimeType = guessMimeType(node.name);
            const blob = new Blob([content], { type: mimeType });
            const url = URL.createObjectURL(blob);

            const a = document.createElement('a');
            a.href = url;
            a.download = node.name;
            document.body.appendChild(a);
            a.click();

            document.body.removeChild(a);
            URL.revokeObjectURL(url);

            Toast.success('下载已开始');
            log.info('asset.manager', {operationId, stage: 'download', result: 'success', durationMs: Date.now() - started, bytes: content.byteLength});
        } catch (error) {
            if (!signal?.aborted) Toast.error(reportFailure('download', operationId, started, error) || '下载失败，请重试');
        }
    }

    private async handleBatchDelete(items: AssetDisplayItem[]): Promise<void> {
        if (items.length === 0) return;
        await this.removeAssets(items.map(item => item.node.name), `确定要永久删除这 ${items.length} 个未引用的文件吗？`);
    }

    private async removeAssets(names: readonly string[], message?: string): Promise<void> {
        const source = this.source;
        if (!source?.remove || this.removing) return;
        this.removing = true;
        const started = Date.now(), operationId = randomUUID();
        // Tauri v2 replaces window.confirm() with a Promise-based dialog.
        try {
            if (message && !await Promise.resolve(confirm(message))) return;
            if (this.source !== source) return;
            await source.remove(names);
            log.info('asset.manager', {operationId, stage: 'remove', result: 'success', durationMs: Date.now() - started, count: names.length});
            if (this.source === source) {
                Toast.success(names.length === 1 ? '删除成功' : `已清理 ${names.length} 个文件`);
                await this.refreshAssetList();
            }
        } catch (error) {
            const reason = reportFailure('remove', operationId, started, error);
            if (this.source === source) Toast.error(reason || '删除附件失败，请重试');
        } finally {
            this.removing = false;
        }
    }

    private insertText(text: string): void {
        if (!this.editor) {
            Toast.info('当前视图不支持插入附件链接');
            return;
        }
        const view = this.editor.getEditorView();
        if (!view) return;

        const range = view.state.selection.main;
        view.dispatch({
            changes: { from: range.from, to: range.to, insert: text }
        });
        this.editor.focus();
        Toast.success('已插入链接');
    }

    private createModalStructure(): void {
        const overlay = document.createElement('div');
        overlay.className = 'mdx-asset-modal-overlay';

        const modal = document.createElement('div');
        modal.className = 'mdx-asset-modal';

        modal.innerHTML = `
            <div class="mdx-asset-header">
                <h3>附件管理</h3>
                <button type="button" class="mdx-asset-close" aria-label="关闭">&times;</button>
            </div>
            <div class="mdx-asset-toolbar">
                <span class="mdx-stats"></span>
                <button type="button" class="mdx-btn mdx-btn--danger mdx-clean-btn" style="display:none"></button>
            </div>
            <ul class="mdx-asset-list"></ul>
        `;

        overlay.appendChild(modal);

        this.overlay = overlay;
        this.listContainer = modal.querySelector('.mdx-asset-list')!;
        this.statsEl = modal.querySelector('.mdx-stats')!;
        this.cleanBtn = modal.querySelector('.mdx-clean-btn')!;

        const closeBtn = modal.querySelector('.mdx-asset-close')!;
        closeBtn.addEventListener('click', () => this.close());

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) this.close();
        });

        // ESC 关闭
        this.escHandler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                this.close();
            }
        };
        document.addEventListener('keydown', this.escHandler);
    }

    private revokeObjectUrls(): void {
        this.objectUrls.forEach(url => URL.revokeObjectURL(url));
        this.objectUrls = [];
    }

    private isPreviewableImage(name: string): boolean {
        return /\.(png|jpg|jpeg|gif|webp|svg|bmp|ico)$/i.test(name);
    }

    private formatFileSize(bytes: number): string {
        if (bytes === 0) return '0 B';

        const units = ['B', 'KB', 'MB', 'GB'];
        const k = 1024;
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        const size = bytes / Math.pow(k, i);

        return `${size.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
    }
}
