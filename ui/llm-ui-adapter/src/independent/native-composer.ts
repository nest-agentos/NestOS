import type {ConversationControls, ConversationModelCatalog, ConversationModelSelection, ConversationSnapshot, ConversationSlashCommand} from '../contracts';
import {composeCommandCatalogs, type CommandCatalog, type CommandDefinition, type CommandSource, type CommandSubmission,
    type ComposerCommand, type SelectorView, type OperationContext, type OperationReceipt} from '@nestos/llm-ui';

import {t} from '@nestos/common';
import {nativeInputPolicy, nativeCommandAvailable, matchesTurn} from './native-input-policy';

/** Hosts register UI, project, Flow or Agent contributions without exposing their services. */
export interface NativeCommandProvider {
    readonly source: CommandSource;
    commands(snapshot: ConversationSnapshot): readonly CommandDefinition[];
    execute(input: CommandSubmission, context: OperationContext): Promise<OperationReceipt>;
    subscribe?(listener: () => void): () => void;
}

/** Native metadata is scoped to a binding; it is not a local LLMConnection. */
export class NativeComposerCapabilities {
    private key?: string;
    private scope?: string;
    private pending?: Promise<boolean>;
    private generation = 0;
    private commandRevision = 0;
    private retryAt = 0;
    private failures = 0;
    private modelScope?: string;
    private modelSession?: string;
    private modelsFailed = false;
    modelNotice() {
        if (this.modelsFailed) return {code: 'MODEL_CATALOG_UNAVAILABLE', message: t('harness.modelsRetry')};
    }
    private models: ConversationModelCatalog = {models: []};
    private commands: ConversationSlashCommand[] = [];
    constructor(private readonly controls: ConversationControls, private readonly report?: (error: unknown) => void, private prepared?: import('../contracts').EditorOptions['conversationInitial']) {}
    load(state: ConversationSnapshot, force = false): Promise<boolean> {
        const scope = JSON.stringify([state.sessionId, state.supportsModels, state.supportsSlashCommands, state.observation?.scope]);
        const key = JSON.stringify([scope, state.slashCommands, state.commandCatalogObservation]);
        if (key === this.key && this.pending) return this.pending;
        if (!force && key === this.key && (this.pending || Date.now() < this.retryAt || !this.failures)) return this.pending ?? Promise.resolve(false);
        if (scope !== this.scope) this.resetScope(state);
        const sameScope = this.scope === scope;
        this.scope = scope; this.key = key; const generation = ++this.generation;
        const prepared = this.prepared; this.prepared = undefined;
        const reading = prepared && !force ? Promise.allSettled([Promise.resolve(prepared.models ?? {models: []}), Promise.resolve(prepared.commands ?? [])] as const) : this.read(state, force, sameScope);
        const work = reading.then(([models, commands]) => {
            if (generation !== this.generation) return false;
            this.modelsFailed = models.status === 'rejected';
            if (models.status === 'fulfilled') {this.models = models.value; this.modelScope = scope;}
            else this.report?.(models.reason);
            if (commands.status === 'fulfilled') this.setCommands(commands.value);
            else this.report?.(commands.reason);
            this.failures = models.status === 'rejected' || commands.status === 'rejected' ? this.failures + 1 : 0;
            this.retryAt = this.failures ? Date.now() + Math.min(15000, 1000 * 2 ** Math.min(this.failures - 1, 4)) : 0;
            return true;
        }).finally(() => {if (this.pending === work) this.pending = undefined;});
        this.pending = work; return work;
    }
    private resetScope(state: ConversationSnapshot): void {
        if (!state.supportsModels || this.modelSession !== state.sessionId) {
            this.models = {models: []};
            this.modelScope = undefined;
            this.modelsFailed = false;
        }
        this.modelSession = state.sessionId;
        this.commands = [];
        this.failures = 0;
        this.retryAt = 0;
        ++this.commandRevision;
    }
    private setCommands(commands: ConversationSlashCommand[]): void {
        if (JSON.stringify(this.commands) !== JSON.stringify(commands)) ++this.commandRevision;
        this.commands = commands;
    }
    async refreshCommands(state: ConversationSnapshot): Promise<void> {
        const generation = this.generation;
        const commands = state.supportsSlashCommands && this.controls.commands ? await this.controls.commands() : [];
        if (generation === this.generation) this.setCommands(commands);
    }
    private read(state: ConversationSnapshot, force: boolean, sameScope: boolean) {
        return Promise.allSettled([
            state.supportsModels && this.controls.models
                ? !force && !this.failures && this.modelScope === this.scope ? Promise.resolve(this.models) : this.controls.models()
                : Promise.resolve({models: []}),
            state.supportsSlashCommands && this.controls.commands
                ? !force && sameScope && state.commandCatalogObservation?.complete ? Promise.resolve(state.slashCommands ?? []) : this.controls.commands()
                : Promise.resolve([]),
        ] as const);
    }
    selectors(): readonly SelectorView[] | undefined {
        if (!this.models.models.length) return this.modelsFailed ? [
            {id: 'modelId', placement: 'end', disabled: true, label: t('harness.modelsOffline'), value: '', choices: []},
            {id: 'reasoningEffort', placement: 'end', disabled: true, label: t('harness.reasoning'), value: '', choices: []},
        ] : undefined;
        const auto = {id: '', label: t('chatSettings.followDefault')};
        return [{id: 'modelId', placement: 'end', label: t('chatInput.model'), value: '', choices: [
            {id: '', label: t('harness.followNativeSettings')}, ...this.models.models.map(model => ({id: model.id, label: model.label}))]},
        {id: 'reasoningEffort', placement: 'end', label: t('harness.reasoning'), value: '', choices: [auto],
            variants: {selectorId: 'modelId', values: Object.fromEntries(this.models.models.map(model => [model.id,
                {value: '', choices: [auto, ...model.reasoningEfforts.map(effort => ({id: effort.id, label: effort.label}))]}]))}}];
    }
    canSteerSelection(values?: Readonly<Record<string, string>>, state?: ConversationSnapshot): boolean {
        if (!values?.modelId && !values?.reasoningEffort) return true;
        if (state && (state.instructionQueue?.items[0]?.selection || state.executedModel && state.observation?.activeTurnId))
            return matchesTurn(state, {modelId: values.modelId, reasoningEffort: values.reasoningEffort});
        if (this.pending || this.modelScope !== this.scope) return false;
        try {
            const selected = this.selection(values), current = this.models.current;
            if (state) return matchesTurn(state, selected, current);
            return !!selected && !!current && selected.modelId === current.modelId
                && (selected.reasoningEffort === undefined || selected.reasoningEffort === current.reasoningEffort);
        } catch {return false;}
    }
    submissionMode(state: ConversationSnapshot, values?: Readonly<Record<string, string>>): 'steer' | 'queue' | 'send' {
        return nativeInputPolicy(state, this.controls, this.canSteerSelection(values, state)).mode;
    }
    catalog(state: ConversationSnapshot): CommandCatalog {
        return {source: {id: 'harness', label: t('harness.remoteAgents')}, commands: this.commands.map(command => ({
            id: command.name, revision: this.commandRevision, name: command.name, description: command.description,
            argumentHint: command.argumentHint, kind: command.kind,
            execution: command.execution,
            disabled: !!command.disabled || !(command.execution === 'query' && state.canQueryCommand ? this.controls.queryCommand : this.controls.command) || !this.available(command, state)}))};
    }
    resolve(name: string): ConversationSlashCommand | undefined {
        const command = this.commands.find(command => command.name === name);
        return command ? {...command} : undefined;
    }
    private available(command: ConversationSlashCommand, state: ConversationSnapshot): boolean {
        return nativeCommandAvailable(state, this.controls, command.execution);
    }
    compose(state: ConversationSnapshot, contributions: readonly CommandCatalog[] = []): readonly ComposerCommand[] {
        return composeCommandCatalogs([...contributions, this.catalog(state)]);
    }
    selection(values?: Readonly<Record<string, string>>): ConversationModelSelection | undefined {
        if (this.modelsFailed || this.models.models.length && this.modelScope !== this.scope)
            throw new Error(t('harness.modelsRetry'));
        if (!values?.modelId) {
            if (values?.reasoningEffort) throw new Error(t('harness.chooseModel'));
            return;
        }
        const model = this.models.models.find(model => model.id === values.modelId);
        if (!model || values.reasoningEffort && !model.reasoningEfforts.some(effort => effort.id === values.reasoningEffort))
            throw new Error(t('harness.selectionInvalid'));
        return {modelId: model.id, ...(values.reasoningEffort ? {reasoningEffort: values.reasoningEffort} : {})};
    }
    dispose(): void {++this.generation;}
}
