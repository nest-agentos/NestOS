import {expect, it, vi} from 'vitest';
import {FSError, MemoryBackend} from '@nestos/vfs-core';
import {FlowLibraryCommand} from '@nestos/app-contracts';
import {SessionCommand} from '@nestos/llm-session/contracts';
import {buildTool, TaskListTool} from '@nestos/tools';
import type {FlowDraft} from '@nestos/llm-flow/contracts';
import {createApplicationRuntime} from '../src/runtime/create-application-runtime';

it('checks the current tool module grant before a deterministic Flow invokes a tool', async () => {
    const invoke = vi.fn(async () => ({data: {value: 'done'}}));
    const tool = buildTool({name: 'PolicyFixture', version: '1.0.0', inputSchema: TaskListTool.inputSchema,
        description: async () => 'Fixture', prompt: async () => '', call: invoke});
    let allowed = false;
    const authorize = vi.fn((action: string, resourceId?: string) => {
        if (action === 'tools.use' && resourceId === 'PolicyFixture' && !allowed)
            throw new FSError('EACCES', 'Tool policy blocked the operation');
    });
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false,
        kernelPlatform: {additionalTools: [tool]}, moduleAuthorization: authorize});
    try {
        const flow: FlowDraft = {id: 'policy-tool', name: 'Policy fixture', draftVersion: 1, updatedAt: 0,
            nodes: [{id: 'tool', name: 'Tool', plugin: 'builtin.tool', pluginVersion: '1.0.0', capabilities: ['PolicyFixture'],
                config: {toolId: 'PolicyFixture', toolVersion: '1.0.0', args: {}, approval: 'none'}, inputs: {}}],
            edges: [], outputs: {result: {value: '${nodes.tool.outputs.result}'}}};
        await runtime.commandBus.execute(FlowLibraryCommand.Restore, {templates: [flow]});
        await runFixture(runtime, 'Denied', 'failed');
        expect(authorize).toHaveBeenCalledWith('tools.use', 'PolicyFixture');
        expect(invoke).not.toHaveBeenCalled();
        allowed = true;
        await runFixture(runtime, 'Granted', 'succeeded');
        expect(invoke).toHaveBeenCalledOnce();
    } finally {await runtime.dispose();}
});

async function runFixture(runtime: Awaited<ReturnType<typeof createApplicationRuntime>>, name: string, status: string) {
    const sessionId = await runtime.sessionRepository.createSession(name);
    await runtime.commandBus.execute(SessionCommand.Bind, {sessionId});
    await runtime.commandBus.execute(SessionCommand.Submit, {target: {kind: 'flow', id: 'policy-tool', version: '1'},
        source: {kind: 'arguments', value: {}}});
    await vi.waitFor(async () => {
        const tasks = await runtime.kernel.kernel.listSessionTasks(sessionId);
        expect(tasks.find(task => task.program.kind === 'kernel-adapters.tool')?.status).toBe(status);
    }, {timeout: 5000});
}
