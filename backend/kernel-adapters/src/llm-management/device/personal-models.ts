import type {LLMConnection, LLMProvider} from '@nestos/driver-llm/contracts';
import {FSError} from '@nestos/vfs-core';

export const isPersonalModelId = (id: string) => /^personal-[a-f0-9-]{36}$/.test(id);

export interface PersonalModelRecord {
    id: string;
    name: string;
    templateId: string;
    model: string;
    apiKey: string;
    endpoint: string;
}
export interface PersonalModelStorage {
    readonly ownerId: string;
    read(): Promise<PersonalModelRecord[]>;
    write(records: PersonalModelRecord[]): Promise<void>;
}
export type PersonalModelInput = Pick<PersonalModelRecord, 'name' | 'templateId' | 'model' | 'apiKey'> & {id?: string};

/** Returns the exact network configuration accepted with the user's key. */
function endpointOf(template: LLMProvider): string {
    const {id, implementation, baseURL, defaultPath, chatPath, geminiPath, anthropicPath, responsesPath, media, authMethod, defaultProtocol, supportedProtocols} = template;
    return JSON.stringify([id, implementation, baseURL, defaultPath, chatPath, geminiPath, anthropicPath, responsesPath, media, authMethod, defaultProtocol, supportedProtocols]);
}

function usableTemplate(provider: LLMProvider): boolean {
    if (provider.enabled === false || provider.id === 'codex' || provider.implementation === 'chatgpt' || provider.credentialMode === 'host') return false;
    try {
        const url = new URL(provider.baseURL);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    } catch {return false;}
}

export function personalModelTemplates(providers: Iterable<LLMProvider>) {
    return [...providers].filter(usableTemplate).map(provider => ({id: provider.id, name: provider.name,
        models: provider.models.map(model => ({id: model.id, name: model.name || model.id}))})).filter(provider => provider.models.length);
}

export class PersonalModels {
    private records = new Map<string, PersonalModelRecord>();
    private tail: Promise<unknown> = Promise.resolve();

    constructor(readonly storage: PersonalModelStorage, private readonly templates: () => ReadonlyMap<string, LLMProvider>) {}

    async initialize() {
        this.records = new Map((await this.storage.read()).map(record => [record.id, record]));
    }
    overview() {
        return {ownerId: this.storage.ownerId, templates: personalModelTemplates(this.templates().values()),
            connections: [...this.records.values()].map(record => this.project(record))};
    }
    save(id: string, input: PersonalModelInput, prepare: () => Promise<void>, publish: () => void) {
        return this.mutate(async () => {
            if (input.id && !this.records.has(id)) throw new FSError('ENOENT', 'Personal model connection not found');
            if (!input.id && this.records.size >= 100) throw new FSError('EBUSY', 'Personal model connection limit reached');
            const template = this.templates().get(input.templateId);
            if (!template || !usableTemplate(template) || !template.models.some(model => model.id === input.model))
                throw new FSError('EINVAL', 'Select a model from an enabled API-key provider');
            const apiKey = input.apiKey.trim();
            if (!apiKey || /[\r\n\x00]/.test(apiKey)) throw new FSError('EINVAL', 'An API key is required');
            const next = new Map(this.records);
            const record = {id, name: input.name.trim(), templateId: template.id, model: input.model, apiKey, endpoint: endpointOf(template)};
            next.set(id, record);
            await prepare();
            await this.commit(next, publish);
            return this.project(record);
        });
    }
    remove(id: string, publish: () => void) {
        return this.mutate(async () => {
            const next = new Map(this.records);
            if (!next.delete(id)) throw new FSError('ENOENT', 'Personal model connection not found');
            await this.commit(next, publish);
        });
    }
    private mutate<T>(work: () => Promise<T>): Promise<T> {
        const next = this.tail.catch(() => {}).then(work);
        this.tail = next;
        return next;
    }
    private async commit(next: Map<string, PersonalModelRecord>, publish: () => void) {
        try {await this.storage.write([...next.values()]);}
        catch (error) {
            this.records = new Map();
            try {await this.initialize();} finally {publish();}
            throw new FSError('EIO', 'Personal connection persistence could not be confirmed; reload before retrying', undefined, undefined,
                error instanceof Error ? error : undefined);
        }
        this.records = next;
        publish();
    }
    get(id: string) {return this.records.get(id);}
    ready(id: string): boolean {const record = this.get(id); return !!record && this.project(record).ready;}
    private project(record: PersonalModelRecord) {
        const {id, name, templateId, model} = record, provider = this.templates().get(templateId);
        return {id, name, templateId, model, ready: !!provider && usableTemplate(provider)
            && endpointOf(provider) === record.endpoint && provider.models.some(item => item.id === model)};
    }
    definitions(): {providers: LLMProvider[]; connections: LLMConnection[]} {
        const providers: LLMProvider[] = [], connections: LLMConnection[] = [];
        for (const record of this.records.values()) {
            const row = this.project(record), template = this.templates().get(row.templateId);
            if (!template) continue;
            const {apiKey: _key, dailyCosts: _costs, ...definition} = template;
            providers.push({...definition, id: row.id, isBuiltin: false, enabled: row.ready,
                models: definition.models.filter(model => model.id === row.model)});
            connections.push({id: row.id, name: row.name, providerId: row.id, enabled: row.ready, tiers: {optimal: row.model}});
        }
        return {providers, connections};
    }
}
