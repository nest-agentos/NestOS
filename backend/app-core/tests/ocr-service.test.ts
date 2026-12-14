import { afterEach, expect, it, vi } from 'vitest';
import { MemoryBackend } from '@nestos/vfs-core';
import type { ILLMService } from '@nestos/driver-llm/contracts';
import { createApplicationRuntime, type ApplicationRuntime } from '../src/runtime/create-application-runtime';
import { OcrService } from '../src/configuration/ocr-service';

let runtime: ApplicationRuntime;
afterEach(async () => { vi.restoreAllMocks(); await runtime?.dispose(); });
async function setup(prepare = true) {
    runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web' });
    const agents = runtime.agentService, fs = await runtime.vfs.openFileSystem('/etc');
    await agents.saveProvider({ baseURL: '', id: 'vision', name: 'Vision', implementation: 'openai-compatible', apiKey: 'test',
        models: [{ id: 'image-model', name: 'Image', supportsVision: true }, { id: 'text-model', name: 'Text' }] });
    await agents.saveConnection({ id: 'ocr', name: 'OCR', providerId: 'vision', tiers: { optimal: 'image-model', fast: 'text-model' } });
    await agents.saveConnection({ id: 'chat', name: 'Chat', providerId: 'vision', tiers: { optimal: 'text-model' } });
    await agents.setDefaultConnection('chat');
    const chat = vi.fn<ILLMService['chat']>().mockResolvedValue({ choices: [{ message: { content: '# Recognized' } }] } as never);
    const service = new OcrService(fs, agents, { chat } as unknown as ILLMService);
    if (prepare) await service.prepareConfiguration();
    return { service, agents, fs, chat };
}
it('loads settings once without creating defaults during reads or readiness checks', async () => {
    const { service, fs, agents } = await setup(false), exists = vi.spyOn(fs.driver, 'exists');
    const create = vi.spyOn(fs.driver, 'createFile'), savePrompt = vi.spyOn(agents, 'saveSystemPrompt');
    const [settings, label, ready] = await Promise.all([service.readSettings(), service.label(), service.ready()]);
    expect(settings).toEqual({ systemPromptId: 'image-to-markdown' }); expect(label).toBeTruthy(); expect(ready).toBe(false);
    expect(exists).toHaveBeenCalledExactlyOnceWith('/llm/ocr.json');
    expect(create).not.toHaveBeenCalled(); expect(savePrompt).not.toHaveBeenCalled();
    await Promise.all([service.prepareConfiguration(), service.prepareConfiguration()]);
    expect(create).toHaveBeenCalledOnce(); expect(savePrompt).toHaveBeenCalledOnce();
});
it('retries settings reads after an IO failure', async () => {
    const { service, fs } = await setup(false);
    vi.spyOn(fs.driver, 'exists').mockRejectedValueOnce(new Error('offline'));
    await expect(service.readSettings()).rejects.toThrow('offline');
    await expect(service.readSettings()).resolves.toEqual({ systemPromptId: 'image-to-markdown' });
});
it('serializes default preparation with saving an explicit configuration', async () => {
    const { service, agents, fs } = await setup(false);
    await agents.saveSystemPrompt({ id: 'custom', name: 'Custom', content: ['Extract'] });
    const settings = { systemPromptId: 'custom', connectionId: 'ocr' };
    await Promise.all([service.save(settings), service.prepareConfiguration()]);
    expect(await service.readSettings()).toEqual(settings);
    expect(JSON.parse(await fs.driver.readContent('/llm/ocr.json', { encoding: 'utf-8' }))).toEqual(settings);
});
it('starts unconfigured, persists explicit choices, and never uses the chat default', async () => {
    const { service, agents, fs, chat } = await setup();
    expect(service.snapshot().connectionId).toBeUndefined();
    await expect(service.recognize(new Blob())).rejects.toThrow(); expect(chat).not.toHaveBeenCalled();
    expect(await agents.getSystemPrompt(service.snapshot().systemPromptId)).toBeTruthy();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    const reopened = new OcrService(fs, agents, { chat } as unknown as ILLMService); await reopened.readSettings();
    expect(reopened.snapshot()).toEqual(service.snapshot());
    expect(await reopened.recognize(new Blob(['image'], { type: 'image/png' }))).toBe('# Recognized');
    expect(chat.mock.calls[0][0]).toBe('ocr');
    expect(chat.mock.calls[0][1]).toMatchObject({ model: 'image-model', messages: [
        { role: 'system' }, { role: 'user', attachments: [{ type: 'image', mimeType: 'image/png' }] },
    ] });
    expect((await agents.getDefaultConnection())?.id).toBe('chat');
});
it('revalidates vision support, connection status and credentials before sending', async () => {
    const { service, agents, chat } = await setup();
    await expect(service.save({ ...service.snapshot(), connectionId: 'chat' })).rejects.toThrow();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    const conn = (await agents.getFullConnection('ocr'))!;
    await agents.saveConnection({ ...conn, enabled: false });
    expect(await service.ready()).toBe(false); await expect(service.recognize(new Blob())).rejects.toThrow();
    await agents.saveConnection({ ...conn, tiers: { optimal: 'text-model' } });
    await expect(service.recognize(new Blob())).rejects.toThrow();
    await agents.saveConnection(conn);
    await agents.saveProvider({ ...(await agents.getFullProvider('vision'))!, apiKey: '' });
    await expect(service.recognize(new Blob())).rejects.toThrow(); expect(chat).not.toHaveBeenCalled();
});
it('resolves shared prompt edits for later requests and retains each submitted prompt', async () => {
    const { service, agents, chat } = await setup();
    await agents.saveSystemPrompt({ id: 'shared', name: 'Shared', content: ['First', 'Keep formulas'] });
    await service.save({ connectionId: 'ocr', systemPromptId: 'shared' });
    await service.recognize(new Blob());
    await agents.saveSystemPrompt({ id: 'shared', name: 'Shared', content: ['Edited'] });
    await service.recognize(new Blob());
    expect(chat.mock.calls[0][1].messages.slice(0, 2).map(m => m.content)).toEqual(['First', 'Keep formulas']);
    expect(chat.mock.calls[1][1].messages[0].content).toBe('Edited');
});
it('keeps deleted references explicit across restart instead of restoring or falling back', async () => {
    const { service, agents, fs, chat } = await setup();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    await agents.deleteConnection('ocr');
    await expect(service.recognize(new Blob())).rejects.toThrow();
    await agents.deleteSystemPrompt(service.snapshot().systemPromptId);
    const reopened = new OcrService(fs, agents, { chat } as unknown as ILLMService); await reopened.readSettings();
    expect(reopened.snapshot()).toEqual(service.snapshot());
    await reopened.prepareConfiguration();
    expect(await agents.getSystemPrompt(service.snapshot().systemPromptId)).toBeNull();
    expect(await reopened.ready()).toBe(false); expect(chat).not.toHaveBeenCalled();
});
it('does not publish failed writes or alter the previous OCR selection', async () => {
    const { service, fs } = await setup(), listener = vi.fn();
    service.subscribe(listener);
    vi.spyOn(fs.driver, 'writeContent').mockRejectedValueOnce(new Error('disk failure'));
    await expect(service.save({ ...service.snapshot(), connectionId: 'ocr' })).rejects.toThrow('disk failure');
    expect(service.snapshot().connectionId).toBeUndefined(); expect(listener).not.toHaveBeenCalled();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    expect(listener).toHaveBeenCalledOnce();
});
it('accepts local Codex vision without an API key but rejects empty prompts', async () => {
    const { service, agents } = await setup();
    await agents.saveProvider({id: 'codex', name: 'Codex', implementation: 'custom', credentialMode: 'host', baseURL: '',
        models: [{id: 'local-vision', name: 'Local vision', supportsVision: true}]});
    await agents.saveConnection({ id: 'conn-codex', name: 'Codex', providerId: 'codex', tiers: { optimal: 'local-vision' } });
    const codex = agents.getProvider('codex')!;
    await service.save({ ...service.snapshot(), connectionId: 'conn-codex' });
    expect(codex.models.some(m => m.supportsVision)).toBe(true);
    await agents.saveSystemPrompt({ id: 'empty', name: 'Empty', content: ['  '] });
    await expect(service.save({ connectionId: 'conn-codex', systemPromptId: 'empty' })).rejects.toThrow();
});
it.each([
    [{ fast: 'cheap-image', standard: 'image-model', optimal: 'image-model' }, 'cheap-image', 'fast'],
    [{ fast: 'text-model', standard: 'image-model', optimal: 'cheap-image' }, 'image-model', 'standard'],
    [{ fast: 'missing', standard: 'image-model' }, 'image-model', 'standard'],
    [{ optimal: 'image-model' }, 'image-model', 'optimal'],
    [{ fast: 'Cheap image', optimal: 'image-model' }, 'cheap-image', 'fast'],
] as const)('selects the lowest configured vision tier for %j', async (tiers, modelId, tier) => {
    const { service, agents, chat } = await setup();
    const provider = (await agents.getFullProvider('vision'))!;
    await agents.saveProvider({ ...provider, models: [...provider.models, { id: 'cheap-image', name: 'Cheap image', supportsVision: true }] });
    await agents.saveConnection({ id: 'ocr', name: 'OCR', providerId: 'vision', tiers });
    expect((await service.connections()).find(item => item.connection.id === 'ocr')).toMatchObject({ available: true, modelId, tier });
    await service.save({ ...service.snapshot(), connectionId: 'ocr' }); await service.recognize(new Blob());
    expect(chat.mock.calls[0][1].model).toBe(modelId);
});
it('does not use unassigned provider models or the implicit first-model fallback', async () => {
    const { service, agents, chat } = await setup();
    for (const tiers of [undefined, { fast: 'missing' }, { optimal: 'text-model', fast: 'text-model' }]) {
        await agents.saveConnection({ id: 'ocr', name: 'OCR', providerId: 'vision', tiers });
        expect((await service.connections()).find(item => item.connection.id === 'ocr')?.available).toBe(false);
        await expect(service.save({ ...service.snapshot(), connectionId: 'ocr' })).rejects.toThrow();
    }
    expect(chat).not.toHaveBeenCalled();
});
it('reevaluates tier capabilities for each new recognition request', async () => {
    const { service, agents, chat } = await setup();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    await service.recognize(new Blob());
    const provider = (await agents.getFullProvider('vision'))!;
    await agents.saveProvider({ ...provider, models: provider.models.map(model => ({ ...model, supportsVision: true })) });
    await service.recognize(new Blob());
    expect(chat.mock.calls.map(call => call[1].model)).toEqual(['image-model', 'text-model']);
});
it('edits the existing recognition prompt and only restores a deleted prompt on explicit editing', async () => {
    const { service, agents } = await setup();
    await service.save({ ...service.snapshot(), connectionId: 'ocr' });
    const id = service.snapshot().systemPromptId;
    await agents.saveSystemPrompt({ id, name: 'My OCR', content: ['Only tables'] });
    expect(await service.preparePromptEditor()).toBe(id);
    expect((await agents.getSystemPrompt(id))?.content).toEqual(['Only tables']);
    await agents.deleteSystemPrompt(id);
    expect(await service.ready()).toBe(false);
    expect(await agents.getSystemPrompt(id)).toBeNull();
    expect(await service.preparePromptEditor()).toBe(id);
    expect(await service.ready()).toBe(true);
});

it('requests a layout only in explicit layout mode without changing the configured prompt', async () => {
    const {service,chat} = await setup();
    await service.save({...service.snapshot(),connectionId:'ocr'});
    const image = new Blob(['test'],{type:'image/png'});
    await service.recognize(image,undefined,'layout');
    await service.recognize(image);
    expect(JSON.stringify(chat.mock.calls[0][1].messages)).toContain('handwriting');
    expect(JSON.stringify(chat.mock.calls[1][1].messages)).not.toContain('handwriting');
});

it('does not insert truncated text or private reasoning and never retries paid OCR', async () => {
    const {service,chat} = await setup();
    await service.save({...service.snapshot(),connectionId:'ocr'});
    for (const [finish_reason, content, thinking, code] of [
        ['length','partial','','OCR_TRUNCATED'], ['stop','','private','OCR_REASONING_ONLY'],
        ['content_filter',null,'','OCR_REFUSED'], ['stop','  ','','OCR_EMPTY'],
    ]) {
        chat.mockResolvedValueOnce({choices:[{finish_reason,message:{content,thinking}}]} as never);
        await expect(service.recognize(new Blob(['test']))).rejects.toThrow(code!);
    }
    expect(chat).toHaveBeenCalledTimes(4);
    expect(chat.mock.calls[0][1].thinking).toBe(false);
    expect(chat.mock.calls[0][1]).not.toHaveProperty("maxTokens");
});

it('prefers provider OCR without a vision tier or a second request on failure', async () => {
    const {agents,fs,chat} = await setup();
    const providers = agents.getProviders().map(p => p.id === 'vision' ? {...p,ocr:{adapter:'deepseek-ocr' as const}} : p);
    vi.spyOn(agents,'getProviders').mockReturnValue(providers);
    const recognizeDocument = vi.fn().mockResolvedValueOnce({format:'ref-box',text:'title'}).mockRejectedValueOnce(new Error('OCR_HTTP_429'));
    const service = new OcrService(fs,agents,{chat,recognizeDocument} as unknown as ILLMService);
    await service.save({...service.snapshot(),connectionId:'chat'});
    expect(await service.label()).toContain('OCR API');
    const image = new Blob(['test'],{type:'image/png'});
    expect(await service.recognize(image,undefined,'layout')).toContain('title');
    await expect(service.recognize(image)).rejects.toThrow('OCR_HTTP_429');
    expect(recognizeDocument).toHaveBeenCalledTimes(2);
    expect(chat).not.toHaveBeenCalled();
});

it('returns structured page layouts and partial errors from a single native PDF request',async()=>{
    const {agents,fs,chat}=await setup();
    const providers=agents.getProviders().map(p=>p.id==='vision'?{...p,ocr:{adapter:'deepseek-ocr' as const}}:p);
    vi.spyOn(agents,'getProviders').mockReturnValue(providers);
    const recognizeDocument=vi.fn().mockResolvedValue({format:'ref-box',pages:[{index:0,text:'intro'},{index:1,code:'OCR_TRUNCATED'}]});
    const service=new OcrService(fs,agents,{chat,recognizeDocument} as unknown as ILLMService);
    await service.save({...service.snapshot(),connectionId:'chat'});
    const pages=await service.recognizePages(new Blob(['data'],{type:'application/pdf'}));
    expect(pages).toEqual([{layout:expect.stringContaining('intro')},{code:'OCR_TRUNCATED'}]);
    expect(recognizeDocument).toHaveBeenCalledOnce();
    expect(chat).not.toHaveBeenCalled();
});
it('validates a one-page connection without changing the OCR default',async()=>{
    const {service,chat}=await setup();
    const before=await service.readSettings();
    await expect(service.recognize(new Blob(),undefined,'layout','chat')).rejects.toThrow();
    expect(chat).not.toHaveBeenCalled();
    await service.recognize(new Blob(),undefined,'layout','ocr');
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]![0]).toBe('ocr');
    expect(await service.readSettings()).toEqual(before);
});
