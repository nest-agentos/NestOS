import type {ResourceScope} from '@nestos/app-contracts';
import {sessionReferenceExcerpt} from './session-references';
import {isTargetRef} from '@nestos/llm-flow/contracts';
import type {IAgentConfigService} from '@nestos/kernel-adapters/contracts';
import type {ICommandBus, RootCallTarget, SubmissionRequest} from '@nestos/llm-session/contracts';
import type {ChatSubmission} from '@nestos/llm-ui';
import {buildExecutorOptions} from '../shell/AgentProvider';
import {AssetService} from '../services/AssetService';
import type {IFileSystem} from '@nestos/vfs-core';

/** Reuse the existing published input form and immutable attachment preparation. */
export async function prepareSessionChatRequest(options: {
    commands: ICommandBus; agents: IAgentConfigService; choice: RootCallTarget; request: SubmissionRequest;
    harnessConnectionId?: string;
    referenceScope?: ResourceScope;
    files: File[]; assets?: IFileSystem; input?: ChatSubmission; signal: AbortSignal;
}): Promise<SubmissionRequest> {
    const {commands, agents, choice, signal, files} = options, request = structuredClone(options.request);
    signal.throwIfAborted();
    const draft = {harnessConnectionId: options.harnessConnectionId, sourceScope: {navigation: 'projects', sessionId: request.expectedSessionId}, text: options.input?.text ?? (request.source.kind === 'composer' ? request.source.text : request.presentation?.text ?? ''), files,
        ...(options.input?.input ? {input: {targetId: options.input.input.targetId, signature: {...options.input.input.signature},
            ...(isTargetRef(options.input.input.target) ? {target: options.input.input.target} : {}), revision: 0, json: JSON.stringify(options.input.input.values)}} : {})};
    const excerpt = await sessionReferenceExcerpt(commands, options.referenceScope ?? draft.sourceScope, draft.text);
    if (excerpt) draft.files = [...files, new File([excerpt], 'session-reference.md', {type: 'text/markdown'})];
    if (/^\/run(?:\s|$)/.test(draft.text) && choice.target.kind !== 'flow' && !choice.input)
        throw new Error('Select a Flow before using /run');
    if (choice.input || choice.target.kind === 'flow') {
        const {prepareAgentFlow, prepareCallTarget} = await import('../flows/agent-flow');
        signal.throwIfAborted();
        const agent = choice.target.kind === 'agent' ? (await buildExecutorOptions(agents)).find(agent => agent.id === choice.target.id) : undefined;
        const prepared = choice.target.kind === 'flow' ? await prepareCallTarget(commands, choice, signal, draft)
            : agent ? await prepareAgentFlow(commands, agent, signal, draft) : null;
        signal.throwIfAborted();
        if (!prepared) throw Object.assign(new Error('Flow input preparation was cancelled or its Agent is unavailable'), {code: 'FLOW_INPUT_CANCELLED'});
        const {flowParameters, ...overrides} = prepared;
        return {...request, source: {kind: 'arguments', value: flowParameters}, presentation: {text: draft.text},
            attachments: [], overrides: {...request.overrides, ...overrides}};
    }
    const attachments = draft.files.length
        ? (await new AssetService(options.assets).prepareUpload(draft.files, request.submission!.id)).files : [];
    signal.throwIfAborted();
    return {...request, attachments, source: {kind: 'composer', text: draft.text, attachments: [], values: {}}};
}
