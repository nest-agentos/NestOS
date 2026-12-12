// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createAIContextMenuConfig} from '@nestos/llm-ui-adapter/startup';

afterEach(() => document.body.replaceChildren());

function fixture(type: 'file' | 'directory', custom: Record<string, unknown>) {
    const updateMetadata = vi.fn(async (_path: string, _values: Record<string, unknown>) => {});
    const agentService = {getAgents: async () => [{id: 'work', name: 'Work'}]};
    const menu = createAIContextMenuConfig({agentService: agentService as never, engine: {driver: {updateMetadata}} as never});
    const node = {id: '/example', type, metadata: {title: '<i>title</i>', custom}};
    const items = menu.items!(node, [{id: 'existing', label: 'existing'}]);
    const run = async (id: string) => {
        const action = items.find(item => 'id' in item && item.id === id);
        if (!action || !('onClick' in action)) throw new Error('Action unavailable');
        await action.onClick?.(node);
    };
    return {updateMetadata, items, run};
}

const click = (action: string) => document.querySelector<HTMLElement>(`[data-action="${action}"]`)!.click();

it.each([
    ['directory', 'ai:setInitialPrompt', 'ai_initialPrompt'],
    ['file', 'ai:setSystemPrompt', 'ai_systemPrompt'],
] as const)('saves and clears only the configured %s prompt', async (type, action, key) => {
    const {updateMetadata, items, run} = fixture(type, {[key]: '</textarea><i>prompt</i>'});
    expect(items[0]).toMatchObject({id: 'existing'});
    await run(action);
    expect(document.querySelector('i')).toBeNull();
    const textarea = document.querySelector('textarea')!;
    expect(textarea.value).toBe('</textarea><i>prompt</i>');
    textarea.value = '  updated  '; click('confirm'); click('confirm');
    expect(updateMetadata).toHaveBeenCalledOnce();
    expect(updateMetadata).toHaveBeenCalledWith('/example', {[key]: 'updated'});
    await vi.waitFor(() => expect(document.querySelector('.ai-cm-overlay')).toBeNull());
    await run(action); click('clear');
    expect(updateMetadata).toHaveBeenLastCalledWith('/example', {[key]: undefined});
});

it('keeps edits available when the host denies metadata changes', async () => {
    const {updateMetadata, run} = fixture('directory', {});
    updateMetadata.mockRejectedValueOnce(Object.assign(new Error('denied'), {code: 'EACCES'}));
    await run('ai:setAgent');
    document.querySelector<HTMLElement>('[data-agent-id="work"]')!.click();
    click('confirm');
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy());
    expect(updateMetadata).toHaveBeenCalledWith('/example', {ai_defaultAgent: 'work'});
    click('cancel');
    expect(document.querySelector('.ai-cm-overlay')).toBeNull();
    expect(updateMetadata).toHaveBeenCalledOnce();
});
