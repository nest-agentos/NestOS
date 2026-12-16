import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {LLMServiceAdapter} from '../../src/llm/llm-service-adapter';
import {LLMDeviceDriver} from '../../src/llm-management/core';
import {createNestosLlmPresets} from '../../src/llm-management/presets';
import {bindModelRequest, guardedStream} from '../../src/llm-management/device/global-model-access';
import {CostStore} from '../../src/llm-management/cost/cost-store';

afterEach(() => {vi.unstubAllGlobals(); vi.restoreAllMocks();});

const usage = {prompt_tokens: 35, completion_tokens: 20, total_tokens: 55};
const params = (effect: string) => bindModelRequest({messages: [{role: 'user' as const, content: 'fixture'}]}, 'task', effect, 'session');

async function setup(managed = false) {
    const observed = vi.fn();
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const accounting = await manager.openFileSystem('/var/lib/accounting');
    const driver = new LLMDeviceDriver(manager, {presets: createNestosLlmPresets(), costFileSystem: accounting,
        globalModelAccess: managed ? {canUse: () => true, subscribe: () => () => {}, admit: async () => undefined, recordUsage: observed} : undefined,
        personalModels: managed ? {ownerId: 'alice', read: async () => [], write: async () => {}} : undefined});
    await driver.init();
    const provider = driver.getFullProvider('deepseek')!;
    await driver.saveProvider({...provider, apiKey: 'fixture', defaultProtocol: 'openai-chat',
        models: provider.models.map(model => ({...model, preferredProtocol: 'openai-chat'}))});
    await driver.writePricing({model_pricing: [{id: 'default', providers: {}, price: [1.25, 4, 0, 0]}]});
    return {driver, observed, client: new LLMServiceAdapter(driver), close: async () => {await driver.dispose(); await manager.dispose();}};
}

it('records sync and streaming usage once per effect in the settings ledger without a budget', async () => {
    const f = await setup();
    try {
        const response = {id: 'response', choices: [{index: 0, message: {role: 'assistant', content: 'OK'}, finish_reason: 'stop'}], usage};
        vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
        await f.client.chat('default', params('sync'));
        await f.client.chat('default', params('sync'));
        const chunk = {id: 's', choices: [{index: 0, delta: {content: 'OK'}, finish_reason: 'stop'}], usage};
        vi.stubGlobal('fetch', vi.fn(async () => new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
            {headers: {'Content-Type': 'text/event-stream'}})));
        for await (const _ of f.client.chatStream('default', params('stream'))) { /* consume */ }
        const rows = await f.driver.queryCosts({providerId: 'deepseek'});
        expect(rows).toMatchObject([{sessionId: 'session', requests: 2, inputTokens: 70, outputTokens: 40, cost: 0.000248}]);
        expect(await f.driver.queryCosts({providerId: 'other'})).toEqual([]);
        expect(JSON.stringify(rows)).not.toContain('fixture');
    } finally {await f.close();}
});

it('keeps a provider success when a history write fails', async () => {
    const f = await setup();
    try {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({choices: [{message: {role: 'assistant', content: 'OK'}}], usage})));
        vi.spyOn(CostStore.prototype, 'recordReceipt').mockRejectedValue(new Error('private storage detail'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(f.client.chat('default', params('failure'))).resolves.toMatchObject({usage});
        expect(warn).toHaveBeenCalledWith('model.cost.record', expect.objectContaining({code: 'COST_HISTORY_WRITE_FAILED'}));
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private storage detail');
    } finally {await f.close();}
});

it('merges split usage for token-only quotas and holds interrupted requests for review', async () => {
    const ticket = {settle: vi.fn(), unknown: vi.fn(), release: vi.fn()};
    const access = {admit: async () => ticket, subscribe: () => () => {}, canUse: () => true};
    const record = vi.fn(), meter = {providerId: 'p', protocol: () => 'openai-chat' as const, record};
    const stream = () => guardedStream(access, 'c', 'm', params('split'), async () => (async function* () {
        yield {choices: [], usage: {prompt_tokens: 35}};
        yield {choices: [{finish_reason: 'stop'}], usage: {completion_tokens: 20}};
    })() as never, undefined, true, meter);
    for await (const _ of await stream()) { /* consume */ }
    expect(ticket.settle).toHaveBeenCalledWith(55, undefined);
    for await (const _ of await stream()) break;
    expect(ticket.unknown).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();
});

it('keeps personal connection receipts out of global consumption', async () => {
    const f = await setup(true);
    try {
        const personal = await f.driver.savePersonalModel({name: 'mine', templateId: 'deepseek',
            model: f.driver.getFullProvider('deepseek')!.models[0].id, apiKey: 'fixturePersonal'});
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({choices: [{message: {role: 'assistant', content: 'OK'}}], usage})));
        await f.client.chat(personal.id, params('private'));
        expect(await f.driver.queryCosts()).toMatchObject([{providerId: personal.id, requests: 1}]);
        expect(f.observed).not.toHaveBeenCalled();
        await f.client.chat('default', params('public'));
        expect(f.observed).toHaveBeenCalledOnce();
        expect(f.observed).toHaveBeenCalledWith(expect.any(String), 55, 124,
            {sessionId: expect.any(String), providerId: expect.any(String), modelId: expect.any(String)});
    } finally {await f.close();}
});
