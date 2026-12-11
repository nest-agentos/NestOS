// @vitest-environment jsdom
import {expect, test, vi} from 'vitest';
import {t} from '@nestos/common';
import {CodeMcpSettingsEditor} from '../../app-settings/src/editors/CodeMcpSettingsEditor';
import {CodeMcpAuditEditor} from '../../app-settings/src/editors/CodeMcpAuditEditor';
import type {CodeMcpAdmin, CodeMcpSettings} from '@nestos/app-contracts';
import type {EditorOptions} from '@nestos/ui-common-adapter';

const row = {sequence: 1, ip: '127.0.0.1', userId: 'admin', projectId: 'alpha', operation: 'read_file',
    stage: 'execution', result: 'success', code: 'OK', durationMs: 12, time: 1, requestId: 'test-request'};
const options = {readOnly: true} as EditorOptions;
function fixture() {
    const view: CodeMcpSettings = {endpoint: 'https://localhost:2443', projects: [], sources: ['source'], credentials: [], users: ['admin'],
        feature: {enabled: true, revision: 1}, vmm: {state: 'inactive', canControl: true, busy: false}};
    const service: CodeMcpAdmin = {
        settings: vi.fn(async () => view),
        audit: vi.fn(async () => ({groups: [{ip: '127.0.0.1', recent: [row]}], water: 1})),
        command: vi.fn(async command => ({operationId: command.operationId, revision: 2})),
        vmm: vi.fn(async () => view.vmm),
        controlVmm: vi.fn(async command => ({...command, code: 'OK', startedAt: 1, state: 'succeeded'})),
    };
    return {service, view, container: document.createElement('div')};
}

function click(container: HTMLElement, text: string) {
    const button = Array.from(container.querySelectorAll('button')).find(button => button.textContent === text);
    expect(button).toBeDefined(); button!.click();
}

test('CodeMCP and audit load separate read models and allow IP drill-down', async () => {
    const {container, service} = fixture();
    const editor = new CodeMcpSettingsEditor(container, service, options);
    await editor.render();
    expect(service.settings).toHaveBeenCalledTimes(1);
    expect(service.audit).not.toHaveBeenCalled();
    await editor.destroy();
    const audit = new CodeMcpAuditEditor(container, service, options);
    try {
        await audit.render();
        expect(container.textContent).toContain('read_file');
        click(container, '127.0.0.1');
        await vi.waitFor(() => expect(service.audit).toHaveBeenCalledWith({ip: '127.0.0.1', water: 1}, expect.any(AbortSignal)));
        expect(service.settings).toHaveBeenCalledTimes(1);
    } finally {await audit.destroy();}
});

test('CodeMCP master access and VMM controls submit separate authorized commands', async () => {
    const {container, service} = fixture();
    const editor = new CodeMcpSettingsEditor(container, service, options);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
        await editor.render();
        click(container, t('codemcp.feature.disable'));
        await vi.waitFor(() => expect(service.command).toHaveBeenCalledWith({action: 'feature', enabled: false, expectedRevision: 1,
            operationId: expect.any(String)}, expect.any(AbortSignal)));
        expect(service.controlVmm).not.toHaveBeenCalled();
        click(container, t('codemcp.vmm.start'));
        await vi.waitFor(() => expect(service.controlVmm).toHaveBeenCalledWith({action: 'start', operationId: expect.any(String)}, expect.any(AbortSignal)));
    } finally {confirm.mockRestore(); await editor.destroy();}
});
