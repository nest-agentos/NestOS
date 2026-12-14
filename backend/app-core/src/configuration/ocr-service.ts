import {modelReasoning, resolveModelProtocol, type ChatCompletionResponse} from '@nestos/driver-llm/contracts';
import {layoutPrompt, regionTranscript} from '@nestos/ocr/protocol';
import { createModuleLogger, randomUUID, t } from '@nestos/common';
import { resolveModelId, hasConnectionCredentials, type IAgentManagementService } from '@nestos/kernel-adapters/contracts';
import { type ModelTier, type LLMProvider, type ILLMService, type ConnectionMeta } from '@nestos/driver-llm/contracts';
import type { IFileSystem } from '@nestos/vfs-core';

export interface OcrSettings { connectionId?: string; systemPromptId: string }
export interface OcrConnection { native?: boolean; connection: ConnectionMeta; modelId?: string; tier?: ModelTier; available: boolean; reason?: string }

/** Only consider models explicitly assigned to this connection, from lowest tier upward. */
function visionModel(connection: ConnectionMeta, providers: LLMProvider[]): { modelId: string; tier: ModelTier } | undefined {
    const provider = providers.find(item => item.id === connection.providerId);
    if (!provider) return;
    for (const tier of ['fast', 'standard', 'optimal'] as const) {
        const configured = connection.tiers?.[tier];
        if (!configured) continue;
        const id = resolveModelId(configured, provider, providers);
        if (provider.models.find(model => model.id === id)?.supportsVision === true) return { modelId: id!, tier };
    }
}
function transcriptionOptions(item: OcrConnection, providers: LLMProvider[]) {
    const provider = providers.find(p => p.id === item.connection.providerId);
    const model = provider?.models.find(m => m.id === item.modelId);
    const protocol = resolveModelProtocol(item.connection, provider, item.modelId!);
    const required = modelReasoning(model, protocol)?.canDisable === false;
    return required ? {} : {thinking: false};
}

function recognitionError(choice: ChatCompletionResponse['choices'][number] | undefined) {
    if (!choice) return 'OCR_NO_CHOICE';
    if (choice.finish_reason === 'length' || choice.finish_reason === 'max_tokens') return 'OCR_TRUNCATED';
    if (choice.finish_reason === 'content_filter' || choice.message?.refusal) return 'OCR_REFUSED';
    if (choice.finish_reason === 'error') return 'OCR_MODEL_ERROR';
    if (!choice.message?.content?.trim()) return choice.message?.thinking ? 'OCR_REASONING_ONLY' : 'OCR_EMPTY';
}

function transcription(response: ChatCompletionResponse, operationId: string, started: number) {
    const choice = response.choices?.[0], code = recognitionError(choice);
    const logger = createModuleLogger('ocr-service');
    const metadata = {operation:'ocr.recognize', operationId, stage:'response', code,
        durationMs:Date.now()-started, finishReason:choice?.finish_reason,
        outputTokens:response.usage?.completion_tokens, thinkingTokens:response.usage?.thinking_tokens};
    if (code) {
        logger.warn('ocr.response', {...metadata, result:'failure'});
        throw Object.assign(new Error(code), {code});
    }
    logger.info('ocr.response', {...metadata, result:'success'});
    return choice.message.content!;
}

const path = '/llm/ocr.json';
const promptId = 'image-to-markdown';

/** Application policy: explicit OCR connection and a shared prompt, independent of chat. */
export class OcrService {
    private settings: OcrSettings = { systemPromptId: promptId };
    private tail: Promise<void> = Promise.resolve();
    private listeners = new Set<() => void>();
    private initialization?: Promise<void>;
    private preparation?: Promise<void>;
    private configured = false;
    constructor(private readonly fs: IFileSystem, private readonly agents: IAgentManagementService,
        private readonly llm: ILLMService, private readonly configurationReadonly = false) {}
    private ensureSettings(): Promise<void> {
        return this.initialization ??= this.loadSettings().catch(error => { this.initialization = undefined; throw error; });
    }
    async readSettings(): Promise<OcrSettings> { await this.ensureSettings(); return this.snapshot(); }
    prepareConfiguration(): Promise<void> {
        if (this.configurationReadonly) return this.ensureSettings();
        return this.preparation ??= this.prepareDefaults().catch(error => { this.preparation = undefined; throw error; });
    }
    private async prepareDefaults(): Promise<void> {
        await this.ensureSettings();
        const work = this.tail.then(async () => {
            if (this.configured) return;
            await this.preparePromptEditor(); await this.persist(this.settings); this.configured = true;
        });
        this.tail = work.catch(() => {}); await work;
    }
    private async loadSettings(): Promise<void> {
        if (await this.fs.driver.exists(path)) {
            const value = JSON.parse(await this.fs.driver.readContent(path, { encoding: 'utf-8' }));
            if (!value || typeof value.systemPromptId !== 'string' || (value.connectionId !== undefined && typeof value.connectionId !== 'string'))
                throw new Error(t('ocr.invalidSettings'));
            this.settings = { systemPromptId: value.systemPromptId, connectionId: value.connectionId }; this.configured = true;
        }
    }
    /** Explicit editing also recreates a deleted prompt; recognition never restores it silently. */
    async preparePromptEditor(): Promise<string> {
        await this.ensureSettings();
        const id = this.settings.systemPromptId;
        if (!await this.agents.getSystemPrompt(id)) await this.agents.saveSystemPrompt({
            id, name: t('ocr.promptName'), content: [t('ocr.promptContent')],
        });
        return id;
    }
    snapshot(): OcrSettings { return { ...this.settings }; }
    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    async connections(): Promise<OcrConnection[]> {
        const providers = this.agents.getProviders();
        return (await this.agents.getConnections()).map(connection => {
            const provider = providers.find(p => p.id === connection.providerId);
            const native = !!provider?.ocr && !!this.llm.recognizeDocument;
            const selected = native ? {native} : visionModel(connection, providers);
            const reason = !connection.enabled ? t('ocr.disabled') : !hasConnectionCredentials(connection) ? t('ocr.noKey')
                : !selected ? t('ocr.noVision') : undefined;
            return { connection, ...selected, available: !reason, reason };
        });
    }
    async save(settings: OcrSettings): Promise<void> {
        await this.ensureSettings();
        const next = { ...settings };
        const work = this.tail.then(async () => {
            const selected = next.connectionId && await this.resolveConnection(next.connectionId);
            if (!selected || !selected.native) await this.resolvePrompt(next.systemPromptId);
            await this.persist(next); this.settings = next; this.configured = true;
            for (const listener of this.listeners) listener();
        });
        this.tail = work.catch(() => {}); return work;
    }
    async label(): Promise<string> {
        await this.ensureSettings();
        const { connectionId } = this.settings;
        if (!connectionId) return t('ocr.unconfigured');
        const item = (await this.connections()).find(item => item.connection.id === connectionId);
        if (!item) return t('ocr.connectionMissing', { id: connectionId });
        return `${item.connection.name} · ${item.native ? 'OCR API' : item.modelId ?? ''}${item.tier ? ' · ' + t(`ocr.tier.${item.tier}`) : ''}${item.reason ? ' · ' + item.reason : ''}`;
    }
    async ready(): Promise<boolean> {
        try { await this.ensureSettings(); const target = await this.resolveConnection(this.settings.connectionId); if (!target.native) await this.resolvePrompt(this.settings.systemPromptId); return true; }
        catch { return false; }
    }
    async recognize(image: Blob, signal?: AbortSignal, mode: 'text' | 'layout' = 'text', connectionId?:string): Promise<string> {
        signal?.throwIfAborted();
        const settings = await this.readSettings();
        const connection = await this.resolveConnection(connectionId??settings.connectionId);
        if (connection.native) return this.nativeRecognition(connection.connection.id, image, mode, signal);
        const prompt = await this.resolvePrompt(settings.systemPromptId);
        signal?.throwIfAborted();
        const instructions = mode === 'layout' ? [...prompt.content, layoutPrompt] : prompt.content;
        const operationId = randomUUID(), started = Date.now();
        const response = await this.llm.chat(connection.connection.id, {
            model: connection.modelId, signal,
            messages: [...instructions.map(content => ({ role: 'system' as const, content })), {
                role: 'user', content: t('ocr.request'),
                attachments: [{ type: 'image', source: image, mimeType: image.type || 'image/jpeg' }],
            }], ...transcriptionOptions(connection, this.agents.getProviders()),
        });
        signal?.throwIfAborted();
        return transcription(response, operationId, started);
    }
    async recognizePages(pdf: Blob, signal?: AbortSignal) {
        const started = Date.now(), logger = createModuleLogger('ocr-service');
        const meta = {operation:'ocr.pdf',operationId:randomUUID()};
        let stage = 'validate';
        try {
            signal?.throwIfAborted();
            if (pdf.type !== 'application/pdf') throw new Error('OCR_INVALID_IMAGE');
            const target = await this.resolveConnection((await this.readSettings()).connectionId);
            if (!target.native || !this.llm.recognizeDocument) throw new Error('OCR_UNSUPPORTED');
            stage = 'request';
            const response = await this.llm.recognizeDocument(target.connection.id,{image:pdf,mode:'layout',signal});
            signal?.throwIfAborted();
            stage = 'layout';
            if (!response.pages?.length) throw new Error('OCR_INVALID_RESPONSE');
            const pages = response.pages.map(page => {
                if (page.code) return {code:page.code};
                try {return {layout:regionTranscript(page.text,'layout')};}
                catch {return {code:'OCR_INVALID_LAYOUT'};}
            });
            const failed = pages.filter(p => 'code' in p).length;
            logger.info('ocr.pdf',{...meta,stage,result:failed ? 'partial':'success',failed,count:pages.length,durationMs:Date.now()-started});
            return pages;
        } catch (error) {
            const code = error instanceof Error && /^OCR_[A-Z_0-9]+$/.test(error.message) ? error.message : 'OCR_REQUEST_FAILED';
            logger.warn('ocr.pdf',{...meta,stage,result:'failure',code,durationMs:Date.now()-started});
            signal?.throwIfAborted();
            throw Object.assign(new Error(code),{code});
        }
    }
    private async nativeRecognition(id: string, image: Blob, mode: 'text' | 'layout', signal?: AbortSignal) {
        const started = Date.now(), logger = createModuleLogger('ocr-service');
        const meta = {operation:'ocr.recognize', operationId:randomUUID(), mode};
        let stage = 'request';
        try {
            signal?.throwIfAborted();
            const result = await this.llm.recognizeDocument!(id, {image, mode, signal});
            signal?.throwIfAborted();
            stage = 'layout';
            const text = regionTranscript(result.text, mode);
            logger.info('ocr.native', {...meta, stage, result:'success', durationMs:Date.now()-started});
            return text;
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            const code = /^OCR_[A-Z0-9_]+$/.test(message) ? message : 'OCR_REQUEST_FAILED';
            logger.warn('ocr.native', {...meta, stage, code, result:'failure', durationMs:Date.now()-started});
            signal?.throwIfAborted();
            throw Object.assign(new Error(code), {code});
        }
    }
    private async resolveConnection(id?: string): Promise<OcrConnection> {
        if (!id) throw new Error(t('ocr.unconfigured'));
        const item = (await this.connections()).find(item => item.connection.id === id);
        if (!item) throw new Error(t('ocr.connectionMissing', { id }));
        if (!item.available) throw new Error(`${item.connection.name}: ${item.reason}`);
        return item;
    }
    private async resolvePrompt(id: string) {
        const prompt = await this.agents.getSystemPrompt(id);
        if (!prompt || !prompt.content.some(text => text.trim())) throw new Error(t('ocr.promptMissing', { id }));
        return structuredClone(prompt);
    }
    private async persist(settings: OcrSettings): Promise<void> {
        const content = JSON.stringify(settings, null, 2);
        if (await this.fs.driver.exists(path)) await this.fs.driver.writeContent(path, content);
        else await this.fs.driver.createFile({ name: 'ocr.json', parentPath: '/llm', content, recursive: true });
    }
}
