import { connectEditorLifecycle } from '@nestos/app-shell/editor-connector';
import { createModuleLogger, randomUUID } from '@nestos/common';
import { defaultEditorFactory } from '@nestos/mdx-adapter';
import { createVFS, pathUtils } from '@nestos/vfs-core';
import { createVFSUI } from '@nestos/vfs-ui';
import { IndexedDBBackend } from '@nestos/vfsdriver-indexeddb';
import '@fortawesome/fontawesome-free/css/all.min.css';
import '@nestos/app-shell/navigation.css';
import '@nestos/app-shell/workspace.css';
import '@nestos/vfs-ui/style.css';
import '@nestos/mdxeditor/style.css';
import '@nestos/mdx-adapter/style.css';

const log = createModuleLogger('demo-vfs');
const operationId = randomUUID();
const started = performance.now();
const dbName = 'VFS_Demo_NestOS_Connector';

function report(error) {
    const code = /^[A-Z][A-Z_0-9]{0,79}$/.test(error?.code) ? error.code : 'DEMO_VFS_FAILED';
    log.warn('demo.vfs', { operationId, stage: 'notes', result: 'failure', code, durationMs: performance.now() - started });
    document.getElementById('error').textContent = `笔记操作失败（${code}）`;
}

async function copyId({ id }) {
    try {
        await navigator.clipboard.writeText(id);
        alert('已复制节点 ID');
    } catch (error) { report(error); }
}

function menuItems(item, defaults) {
    const markdown = item.type === 'file' && /\.(md|txt)$/i.test(item.id);
    return [
        ...defaults.map(action => markdown && action.id === 'export' ? { ...action, label: '导出为 Markdown' } : action),
        { type: 'separator' },
        { id: 'share-file', label: '分享…', iconHTML: '<i class="fas fa-share-alt"></i>',
            hidden: node => node.type !== 'file', onClick: node => alert(`分享演示「${node.metadata.title}」`) },
        { id: 'copy-id', label: '复制节点 ID', iconHTML: '<i class="fas fa-fingerprint"></i>', onClick: copyId },
    ];
}

function createNotes(fs) {
    return createVFSUI({
        sessionListContainer: document.getElementById('sidebar-container'),
        title: '我的笔记',
        fileCreation: { startupFileName: 'Welcome.md', startupContent: '# Welcome\n\nStart writing your notes here.' },
        contextMenu: { items: menuItems },
        exportItem: async ({ path, type }) => {
            if (type !== 'file' || !/\.(md|txt)$/i.test(path)) return null;
            const name = pathUtils.basename(path).replace(/\.(md|txt)$/i, '.md');
            return { name, content: await fs.driver.readContent(path), mimeType: 'text/markdown;charset=utf-8' };
        },
        onError: report,
    }, fs);
}

async function start() {
    const { manager } = await createVFS({ rootBackend: new IndexedDBBackend({ dbName }) });
    let notes, disconnect;
    async function dispose() {
        try { await disconnect?.(); }
        finally { notes?.destroy(); await manager.dispose(); }
    }
    try {
        const fs = await manager.openFileSystem('/notes');
        notes = createNotes(fs);
        disconnect = connectEditorLifecycle(notes, fs, document.getElementById('editor-container'), defaultEditorFactory, {
            initialMode: 'render',
            recoveryScope: dbName,
            onSidebarToggle: collapsed => document.getElementById('sidebar-container').classList.toggle('is-collapsed', collapsed),
            onResourceActivated: path => { document.getElementById('app-container').dataset.mobileView = path ? 'detail' : 'list'; },
        });
        await notes.start();
        await disconnect.whenReady();
        log.info('demo.vfs', { operationId, stage: 'notes', result: 'ready', durationMs: performance.now() - started });
        window.addEventListener('pagehide', event => { if (!event.persisted) void dispose().catch(report); });
    } catch (error) {
        await dispose().catch(report);
        throw error;
    }
}

start().catch(report);
