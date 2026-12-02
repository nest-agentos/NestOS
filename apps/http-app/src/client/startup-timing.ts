export function markEditorReady(): void {
    performance.mark('nestos:editor-ready');
    performance.measure('nestos:entry-to-editor', 'nestos:entry', 'nestos:editor-ready');
    if (performance.getEntriesByName('nestos:document').length)
        performance.measure('nestos:document-to-editor', 'nestos:document', 'nestos:editor-ready');
}
