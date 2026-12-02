export function mountWorkspaceLayout(container: HTMLElement, opening: boolean) {
    container.querySelectorAll(':scope > :not(.workspace-status)').forEach(node => node.remove());
    const layout = document.createElement('div');
    layout.className = 'mm-layout';
    if (opening) layout.dataset.workspaceOpening = 'true';
    const sidebar = document.createElement('div');
    sidebar.className = 'mm-sidebar';
    const editor = document.createElement('div');
    editor.className = 'mm-editor-area';
    layout.append(sidebar, editor);
    container.append(layout);
    return {layout, sidebar, editor};
}
