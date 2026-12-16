import {resolveChatImageResize} from './image-processing-session';
import {getLocale} from '@nestos/common';
import {presentChatButton} from '../../independent/button-presentation';
import {diagnoseDictation} from '../../shell/dictation-diagnostics';
import {InputPluginRegistry} from '@nestos/llm-ui';
import {createInputSurface, type DictationInputOptions, type InputExtension, type InputSurface} from '@nestos/ui-common';
import {isCommandInput, resizeMessageInput} from '@nestos/llm-ui';
import {Modal, Toast} from '@nestos/ui-common-adapter';
// @file: llm-ui/components/input/ChatInputView.ts

import type { IChatInputPresenter, IChatInputConfig } from '../../domain/ports/IChatInputPresenter';
import type { ChatInputInteraction, InteractionReply } from '../../domain/ports/IChatInputPresenter';
import type {
    ExecutorOption, ConnectionOption,
    ChatOverrides, SkillInfo, FileSuggestion,
} from '../../domain/types';
import { t, randomUUID, ENTITY_ICONS, CHAT_ICONS } from '@nestos/common';
import {sameTargetRef, type TargetRef, type JsonValue} from '@nestos/llm-flow/contracts';
import type {RootCallTarget, RootTargetCatalog} from '@nestos/llm-session/contracts';
import {WorkspaceCallTargets} from './WorkspaceCallTargets';
import {draftFileId, validDraftToken} from '../../domain/draft-file-identity';
import {draftSettings} from '../../domain/submission-draft';
import {canonicalJson} from '../../utils/canonical-json';
import {sameInputDraft, type WorkspaceArgumentDraft} from '../../domain/input-draft';
import {sameInputContextDraft, type InputContextDraft} from '../../domain/context-draft';
import {WorkspaceContextPicker, type ContextOptionsPort, type ContextScope} from './WorkspaceContextPicker';
import { type ModelTier } from '@nestos/driver-llm/contracts';
import { ChatInputTemplates } from '../templates/ChatInputTemplates';
import type { InputPlugin, InputPluginContext } from './plugins/InputPlugin';
import { SlashSuggestionsPlugin } from './plugins/NativeSlashCommandPlugin';
import { MentionPlugin } from './plugins/MentionPlugin';
import { TokenMeterPlugin } from './plugins/TokenMeterPlugin';
import { PopupPanel } from '@nestos/llm-ui';
import type { PopupItem } from '@nestos/llm-ui';
import { AttachmentManager } from './AttachmentManager';
import {knownImageFileState} from './image-file-state';
import {ImageResizeSettings} from './ImageResizeSettings';
import {type ImageResizePolicy} from '@nestos/image-parser';
import { ToolOutputPanel } from './ToolOutputPanel';
import { HelpPanel } from './HelpPanel';
import { SkillPanel } from './SkillPanel';
import {NativeModelControl} from './NativeModelControl';
import { ConnectionTierController } from './ConnectionTierController';
import { ConnectionReadiness, type ConnectionLoadState } from './ConnectionReadiness';
import { isDirectCommandInput } from '../../commands/direct-command';
import { agentUnavailableReason, type AgentFlowDraftInput, type AgentFlowSubmission } from '../../flows/agent-flow';
import { ExecutionModeControl } from './ExecutionModeControl';
import { InteractionPanel } from './InteractionPanel';
import { delegate } from '../../utils/domEvents';

export interface ChatInputOptions {
    inputExtensions?: readonly InputExtension[];
    instructionQueue?: boolean;
    flushDraft?: () => Promise<void>;
    persistImageFiles?: (files: File[], resize: ImageResizePolicy) => Promise<void>;
    nativeModels?(executorId: string): Promise<import('../../contracts').ConversationModelCatalog>;
    /** Host-owned menu slot for immutable conversation mode information. */
    executionModeInfo?: HTMLElement;
    executorUsage?: import('@nestos/ui-common-adapter').EditorOptions['executorUsage'];
    attachments?: boolean;
    attachmentAccept?: string;
    attachmentHint?: string;
    executorLocked?: boolean;
    maxAgentExchanges?: number;
    onIndependentSend?: ChatInputOptions['onSend'];
    onSend: (text: string, files: File[], executorId: string, overrides?: ChatOverrides, target?: TargetRef) => Promise<void | false>;
    flowCommandSelectsTarget?: boolean;
    requestCallTargets?(): Promise<RootTargetCatalog>;
    contextOptions?: ContextOptionsPort;
    contextScope?(): ContextScope | undefined;
    contextRevisionFloor?(): number;
    prepareCallTarget?(target: RootCallTarget, signal: AbortSignal, draft: AgentFlowDraftInput): Promise<AgentFlowSubmission | null>;
    prepareAgentFlow?(agent: ExecutorOption, signal: AbortSignal, draft: AgentFlowDraftInput): Promise<AgentFlowSubmission | null>;
    onStop: () => void;
    onExecutorChange?: (executorId: string) => void;
    onConfigureExecutor?: () => void;
    onSwitchExecutionTarget?: (input: {text: string; files: File[]}) => Promise<void>;
    onDraftChange?: (config: IChatInputConfig, files: File[]) => void;
    onConfigChange?: (config: IChatInputConfig) => void;
    initialAgents?: ExecutorOption[];
    initialConfig?: Partial<IChatInputConfig>;
    /** 获取所有可用连接列表，供 Connection 覆盖下拉使用。 */
    onRequestConnections?: () => Promise<ConnectionOption[]>;

    // ── Kernel callbacks ────────────────────────────────────────────────────

    /**
     * 获取可用 Skill 列表（含 loaded 状态）。
     *
     * 仅在 kernel 模式可用时由 Shell 注入。
     * ChatInput 在设置面板打开时调用此函数刷新列表。
     */
    onConfigureCapabilities?: () => void;
    onRequestSkills?: () => Promise<SkillInfo[]>;
    onRequestMcpApproval?: (skillId:string)=>Promise<void>;

    /**
     * 加载 Skill 到当前 kernel 会话。
     *
     * 调用后 kernel 的 IToolService 会注册该 Skill 的工具，
     * system prompt 会追加 Skill 的使用指令。
     *
     * @returns 新加载的工具 ID 列表
     */
    onLoadSkill?: (skillId: string) => Promise<string[]>;

    /**
     * 卸载 Skill。
     */
    onUnloadSkill?: (skillId: string) => Promise<void>;

    /**
     * 获取当前可用 Skill 列表（含 loaded 状态）。
     *
     * 供 SlashCommandPlugin 动态生成 Skill 快捷命令，每次弹出面板时调用。
     */
    getSkills?: () => SkillInfo[];

    // ── @mention 文件引用 ─────────────────────────────────────────────────────

    /**
     * 用户键入 `@` 后，根据 query 返回文件建议列表。
     *
     * 由 Shell 注入：调用 sessionEngine.searchFiles(query) 或
     * 遍历当前模块 VFS 节点。未提供时 `@` 不触发文件选择器。
     *
     * 返回的 `path` 字段将以 Markdown 链接形式插入输入框，
     * 发送时由 AttachmentProcessor 自动解析并附加文件内容。
     */
    onRequestFiles?: (query: string, options?: { includeIgnored?: boolean; signal?: AbortSignal }) => Promise<FileSuggestion[]>;

    /** Standard scoped references for Flow command arguments; never ordinary chat attachments. */
    onRequestReferences?: (query: string, options?: {includeIgnored?: boolean}) => Promise<FileSuggestion[]>;

    /** Host-owned image recognition, shared configuration and live connection label. */
    ocr?: import('@nestos/app-contracts/services').OcrControls;

    /**
     * 预留（本期不接线）：语音转文字。
     * 实现后将复用 OcrReviewPanel 的审阅流程把转写文本插入输入框。
     */
    onTranscribeAudio?: (audio: Blob) => Promise<string>;

    /**
     * 导航到设置页（如点击连接 badge 跳转到具体连接的编辑页）。
     * resourceId: 'connections' | 'providers'
     * anchor:  连接时 'conn:<id>'，Provider 时 '<providerId>'
     */
    onNavigateSettings?: (target: { resourceId: string; anchor?: string }) => void;
}

function sameContextScope(expected: ContextScope, current?: ContextScope): boolean {
    return !!current && expected.sessionId === current.sessionId && expected.branchId === current.branchId;
}

interface ComposerSubmission {
    independent?: boolean;
    text: string; submitted: string; executor: string; files: File[]; target?: TargetRef; revision: number;
    draftScope?: string;
    preparedToken?: string;
    context?: InputContextDraft; scope?: ContextScope; remote: boolean; overrides?: ChatOverrides; arguments?: WorkspaceArgumentDraft;
}

/**
 * ChatInput — 实现 IChatInputPresenter
 *
 * Shell 只通过 IChatInputPresenter 交互。
 * 内部 DOM 操作完全封装。
 */
export class ChatInput implements IChatInputPresenter {
    private contextPicker?: WorkspaceContextPicker;
    private callTargets?: WorkspaceCallTargets;
    private targetPickerGeneration = 0;
    private flowPreparation?: AbortController;
    private agentNotice?: HTMLElement;
    private connectionLoadRevision = 0;
    private connectionsDisposed = false;
    private connectionLoadState: ConnectionLoadState = 'loading';
    private connectionReadiness!: ConnectionReadiness;
    private checkingConnection = false;
    private readonly resizeInput = () => this.adjustTextareaHeight();
    private get dictation() {return this.surface.dictation!;}
    private surface!: InputSurface;
    private voiceDraft?: {text: string; files: number};
    private voiceTurn?: {startedLoading: boolean; accepted: boolean};
    private transcribingVoice = false;
    private submittingVoice = false;
    private textarea!: HTMLTextAreaElement;
    private sendBtn!: HTMLButtonElement;
    private stopBtn!: HTMLButtonElement;
    private attachBtn!: HTMLButtonElement;
    private settingsBtn!: HTMLButtonElement;
    private webSearchQuickBtn!: HTMLButtonElement;
    private historySlider!: HTMLInputElement;
    private historyValue: HTMLSpanElement | null = null; // removed from new template
    private streamToggle!: HTMLInputElement;
    private settingsPanel!: HTMLElement;
    private flowIdInput!: HTMLInputElement;
    private branchModeSelect!: HTMLSelectElement;
    private retentionModeSelect!: HTMLSelectElement;
    private fileInput!: HTMLInputElement;
    private attachmentContainer!: HTMLElement;
    private inputWrapper!: HTMLElement;

    // ── Agent Picker (custom combobox, popup via PopupPanel) ─────────────────
    private agents: ExecutorOption[] = [];
    private readonly nativeModels: NativeModelControl;
    hideNativeModelPicker(): void {this.nativeModels.hide(); this.pluginRegistry.blur();}
    private textRevision = 0;
    private draftToken = randomUUID();
    private draftBasis?: string;
    private draftScope?: string;
    setDraftScope(id: string): void {
        if (this.draftScope === id) return;
        this.draftScope = id; ++this.textRevision; this.cancelPendingSend(); this.syncContext();
    }
    private observedText = '';
    getDraftRevision(): number {
        if (this.observedText !== this.textarea.value) {this.observedText = this.textarea.value; ++this.textRevision;}
        return this.textRevision;
    }
    getNativeModelSelection() {return this.nativeModels.selection();}
    setNativeModelsAvailable(enabled: boolean): void {
        const agent = this.agents.find(row => row.id === this.config.agentId);
        if (agent) agent.supportsModels = enabled;
        this.nativeModels.setAvailable(enabled);
        if (enabled) this.container.querySelector<HTMLElement>('.llm-input__execution-source')!.hidden = true;
    }
    private agentPickerBtn!: HTMLButtonElement;
    private agentNameEl!: HTMLSpanElement;
    private agentMetaEl!: HTMLSpanElement;
    private agentIconEl!: HTMLSpanElement;
    private agentPopup: PopupPanel | null = null;

    // ── Prompt Picker (preset prompts dropdown, popup via PopupPanel) ────────
    private promptPickerWrapper!: HTMLElement;
    private promptPickerBtn!: HTMLButtonElement;
    private promptPopup: PopupPanel | null = null;

    private outsideClickHandler: ((e: MouseEvent) => void) | null = null;
    private loading = false;
    private availability: {canSend: boolean; canInterrupt: boolean; canCommand?: boolean; canQueryCommand?: (text: string) => boolean} = {canSend: true, canInterrupt: true};
    private files: File[] = [];
    private restoringRecovery = false;
    private settingsExpanded = false;
    private currentAgentId: string = 'default';
    private switchingTarget = false;

    private skillPanel?: SkillPanel;
    private skillModal?: Modal;
    private reasoningIdentity?: string;
    private reasoningPreferences = new Map<string, { effort?: string; thinking?: boolean }>();
    private connectionTier!: ConnectionTierController;
    private executionMode!: ExecutionModeControl;

    // ── Help panel ───────────────────────────────────────────────────────────
    private helpPanel!: HelpPanel;

    // ── More menu ─────────────────────────────────────────────────────────────
    private moreBtn!: HTMLButtonElement;

    // ── Tool output panel ─────────────────────────────────────────────────────
    private toolOutput: ToolOutputPanel;
    private interactionPanel: InteractionPanel;

    // ── Session profile ───────────────────────────────────────────────────────
    private systemPromptAppendInput!: HTMLTextAreaElement;

    // ── Plugin system ────────────────────────────────────────────────────────
    private readonly pluginRegistry = new InputPluginRegistry<InputPluginContext, string>();
    private get plugins(): readonly InputPlugin[] {return this.pluginRegistry.plugins;}
    private pluginCtx: InputPluginContext | null = null;
    private tokenMeterPlugin: TokenMeterPlugin | null = null;

    // ── Attachment manager ────────────────────────────────────────────────────
    private attachmentMgr!: AttachmentManager;
    private imageSettings?: ImageResizeSettings;

    private config: IChatInputConfig = {
        text: '',
        agentId: 'default',
        settings: {
            executionMode: 'chat',
            connectionId: undefined,
            modelTier: 'auto',
            historyLength: -1,
            streamMode: true,
            branchMode: 'continue',
            retentionMode: 'persistent',
        },
    };

    /** 上次已通知的 settings JSON — 内容不变则跳过保存 */
    private lastNotifiedSettings: string | null = null;

    constructor(private container: HTMLElement, private options: ChatInputOptions) {
        if (options.initialConfig) {
            this.config = this.mergeConfig(this.config, options.initialConfig);
        }
        this.currentAgentId = this.config.agentId;

        this.render();
        this.imageSettings = new ImageResizeSettings(this.settingsPanel.querySelector<HTMLElement>('.llm-input__settings-body')!,
            () => ({override: this.config.settings.imageResize, agent: this.agents.find(agent => agent.id === this.config.agentId)?.imageProcessing?.resize}),
            resize => {this.config.settings.imageResize = resize; this.notifyConfigChange();});

        // 面板必须在 render()（写入模板 + bindElements）之后构造，DOM 才存在。
        this.nativeModels = new NativeModelControl(container, () => this.options.nativeModels!(this.config.agentId), error => Toast.error(String(error)), selection => {
            this.config.settings.nativeModelSelection = selection ? {executorId: this.config.agentId, ...selection} : undefined;
            this.notifyConfigChange();
        });
        this.toolOutput = new ToolOutputPanel(container, () => this.textarea?.focus());
        this.interactionPanel = new InteractionPanel(container);
        this.helpPanel = new HelpPanel(container, {
            hasFiles: () => !!this.options.onRequestFiles,
            onCloseSettings: () => this.toggleSettings(false),
        });
        this.connectionTier = new ConnectionTierController(container, {
            onReasoning: (caps, identity, selected) => this.syncModelReasoning(caps, identity, selected),
            onRefreshConnections: () => this.refreshConnections(),
            onNavigateSettings: (target) => this.options.onNavigateSettings?.(target),
            onChange: () => {
                this.config.settings.connectionId = this.connectionTier.getConnectionId();
                this.config.settings.modelTier = this.connectionTier.getModelTier();
                this.updateActiveBadges();
                this.refreshConnectionStatus();
                this.notifyConfigChange();
            },
        });

        this.connectionReadiness = new ConnectionReadiness(container, {
            navigate: target => this.options.onNavigateSettings?.(target),
            choose: () => this.openConnectionPicker(), retry: () => { void this.refreshConnections(); },
        });

        this.bindEvents();
        this.executionMode = new ExecutionModeControl(container, mode => {
            this.config.settings.executionMode = mode;
            this.notifyConfigChange();
        }, options.maxAgentExchanges, options.executionModeInfo);
        this.initExecutors();
        this.bindCallTargets();
        this.contextPicker = new WorkspaceContextPicker(container.querySelector<HTMLElement>('.llm-input__options-body')!, () => this.options.contextOptions,
            context => {this.setConfig({context}); this.notifyConfigChange();}, () => this.options.contextRevisionFloor?.() ?? 0);
        this.syncUIFromConfig();
        this.syncContext();
        this.restoreDraftToken(options.initialConfig?.draftToken);
        if (options.attachments === false) this.attachBtn.hidden = true;
        if (options.attachmentAccept) this.fileInput.accept = options.attachmentAccept;
        if (options.attachmentHint) this.attachBtn.title = options.attachmentHint;
        this.applyAvailability();
        this.loadConnections();
        window.addEventListener('resize', this.resizeInput);
        window.visualViewport?.addEventListener('resize', this.resizeInput);
        this.adjustTextareaHeight();

        // TokenMeterPlugin — always registered, shows token stats after each response
        const tokenMeter = new TokenMeterPlugin();
        this.tokenMeterPlugin = tokenMeter;
        this.registerPlugin(tokenMeter);

        // Register MentionPlugin if file-request callback is available
        if (options.onRequestFiles || options.onRequestReferences) this.registerMentions();
        if (options.flowCommandSelectsTarget) this.registerPlugin(new SlashSuggestionsPlugin(async () =>
            this.options.flowCommandSelectsTarget ? [
                {name: 'run', description: t('flow.source.runCommand'), argumentHint: '@notes:/file @/file'},
                {name: 'flow', description: t('flow.invoke.description'), argumentHint: '"name" @notes:/file @/file'},
            ] : [], () => !!this.options.flowCommandSelectsTarget));

    }

    /**
     * 注册插件（init 后、bindEvents 后调用）
     */
    registerPlugin(plugin: InputPlugin): void {

        this.pluginRegistry.register(plugin);

        // Track known plugins for typed access
        if (plugin.id === 'token-meter') {
            this.tokenMeterPlugin = plugin as TokenMeterPlugin;
        }
    }

    private voiceOptions(): DictationInputOptions {
        return {locale: getLocale(),
            presentButton: presentChatButton, onDiagnostic: diagnoseDictation,
            beginTurn: () => this.beginVoiceTurn(),
            canRepeat: () => this.sameVoiceDraft() && this.canVoiceListen(),
            sendTurn: () => this.sendVoiceTurn(),
            exitTurn: () => this.endVoiceTurn(),
            updateText: text => this.transcribeVoice(text)};
    }
    private canVoiceListen(): boolean {
        return (!this.loading || this.canQueue()) && !document.hidden && this.submitting === 0 && !this.checkingConnection
            && !this.attachmentMgr?.images.busy && !this.textarea.value.trim() && !this.files.length
            && !this.config.context && this.availability.canSend && !this.sendBtn.disabled;
    }
    private sameVoiceDraft(): boolean {
        return !!this.voiceDraft && this.voiceDraft.text === this.textarea.value && this.voiceDraft.files === this.files.length;
    }
    private beginVoiceTurn(): boolean {
        this.voiceDraft = undefined;
        if (!this.canVoiceListen()) return false;
        this.voiceDraft = {text: this.textarea.value, files: this.files.length};
        return true;
    }
    private transcribeVoice(text: string): void {
        const unchanged = this.sameVoiceDraft();
        this.transcribingVoice = true;
        try {
            this.textarea.value = text;
            this.textarea.dispatchEvent(new Event('input', {bubbles: true}));
        } finally {this.transcribingVoice = false;}
        this.voiceDraft = unchanged ? {text: this.textarea.value, files: this.files.length} : undefined;
    }
    private sendVoiceTurn(): void {
        const unchanged = this.sameVoiceDraft();
        this.voiceDraft = undefined;
        const text = this.textarea.value.trim();
        if (!unchanged || !text || text.startsWith('/') || (this.loading && !this.canQueue()) || this.sendBtn.disabled) return;
        const turn = this.voiceTurn = {startedLoading: false, accepted: false};
        this.dictation.waitForReply(true);
        this.submittingVoice = true;
        let pending: Promise<void>;
        try {pending = this.triggerSend();}
        finally {this.submittingVoice = false;}
        void pending.finally(() => {
            if (this.voiceTurn === turn && !turn.accepted) this.endVoiceTurn();
        });
    }
    private endVoiceTurn(): void {
        this.voiceDraft = undefined;
        this.voiceTurn = undefined;
        this.dictation.waitForReply(false);
    }
    private resumeVoiceTurn(): void {
        if (!this.voiceTurn?.accepted || !this.voiceTurn.startedLoading || this.loading) return;
        if (!this.canVoiceListen()) {this.endVoiceTurn(); return;}
        this.voiceTurn = undefined;
        this.dictation.resume();
    }

    private initPluginSystem(): void {
        this.pluginCtx = {
            textarea: this.textarea,
            container: this.container,
            getText: () => this.textarea.value,
            getDraftRevision: () => this.getDraftRevision(),
            setText: (text) => {
                this.textarea.value = text;
                this.config.text = text;
                this.getDraftRevision();
                this.adjustTextareaHeight();
            },
            insertAtCursor: (text) => {
                const pos = this.textarea.selectionStart;
                const before = this.textarea.value.slice(0, pos);
                const after = this.textarea.value.slice(pos);
                this.pluginCtx!.setText(before + text + after);
                this.textarea.selectionStart = this.textarea.selectionEnd = pos + text.length;
            },
            replaceRange: (start, end, text) => {
                const val = this.textarea.value;
                this.pluginCtx!.setText(val.slice(0, start) + text + val.slice(end));
                this.textarea.selectionStart = this.textarea.selectionEnd = start + text.length;
            },
            getCursorPosition: () => this.textarea.selectionStart,
            setCursorPosition: (pos) => {
                this.textarea.selectionStart = this.textarea.selectionEnd = pos;
            },
            triggerSend: () => this.triggerSend(),
            focus: () => this.textarea.focus(),
            getAgentId: () => this.config.agentId,
        };

        this.pluginRegistry.setContext(this.pluginCtx);
    }

    // ================================================================
    // IChatInputPresenter 实现
    // ================================================================

    setLoading(loading: boolean): void {
        this.loading = loading;
        const queue = this.canQueue();
        const locked = loading && !queue;
        this.syncExecutionMode();
        this.sendBtn.style.display = locked ? 'none' : 'flex';
        this.sendBtn.title = t(loading && queue ? 'session.instructions.add' : 'chatInput.send');
        this.sendBtn.setAttribute('aria-label', this.sendBtn.title);
        this.stopBtn.style.display = loading ? 'flex' : 'none';
        this.textarea.disabled = false;
        this.agentPickerBtn.disabled = locked;
        this.connectionTier.setLoading(locked);
        this.attachBtn.disabled = locked;
        this.settingsBtn.disabled = locked;
        if (this.moreBtn) this.moreBtn.disabled = locked;

        if (loading) { this.toggleSettings(false); this.closeToolbarMenus(); if (this.voiceTurn) this.voiceTurn.startedLoading = true; }
        this.applyAvailability();
        if (!loading) this.resumeVoiceTurn();
    }

    setAvailability(value: {canSend: boolean; canInterrupt: boolean; canCommand?: boolean; canQueryCommand?: (text: string) => boolean}): void {
        this.availability = value; this.applyAvailability();
    }

    private applyAvailability(): void {
        const independent = this.container.querySelector<HTMLButtonElement>('[data-independent-call]');
        if (independent) {independent.hidden = !this.options.onIndependentSend; independent.disabled = !this.inputAvailable() || this.submitting > 0 || this.checkingConnection;}
        const command = isDirectCommandInput(this.textarea.value) || this.textarea.value.trimStart().startsWith('/');
        this.sendBtn.style.display = this.loading && !this.canQueue() && !this.canQuery() && !this.independentQueryAvailable() ? 'none' : 'flex';
        this.sendBtn.disabled = !this.inputAvailable() || this.submitting > 0 && !this.independentQueryAvailable() || this.checkingConnection || !!this.attachmentMgr?.images.busy || (!!this.connectionReadiness?.blocked && !command)
            || (!!this.targetIssue() && !command);
        this.stopBtn.disabled = !this.availability.canInterrupt;
        this.agentPickerBtn.disabled = (this.loading && !this.canQueue()) || !!this.options.executorLocked;
    }

    private inputAvailable(): boolean {
        return this.availability.canSend || this.canQuery() || this.independentQueryAvailable();
    }
    private independentQueryAvailable(): boolean {return !!this.availability.canQueryCommand?.(this.textarea.value);}
    private canQuery(): boolean {return !!this.availability.canCommand && isCommandInput(this.textarea.value);}
    private canQueue(): boolean {
        return !!this.options.instructionQueue && (!this.config.settings.flowId || !!this.callTargets);
    }

    private requiresConnection(): boolean {
        return !!this.options.onRequestConnections && !this.config.agentId.startsWith('remote:') && !this.config.settings.flowId && !this.agentFlow();
    }

    private selectedExecutor(): ExecutorOption | undefined { return this.config.target?.kind === 'flow' ? undefined : this.agents.find(agent => agent.id === this.config.agentId); }
    private referenceInput(): boolean {
        return /^\/(?:run|flow)(?:\s|$)/.test(this.textarea.value);
    }
    private registerMentions(): void {
        this.registerPlugin(new MentionPlugin({onRequestFiles: (query, options) =>
            this.referenceInput() && this.options.onRequestReferences
                ? this.options.onRequestReferences(query, {includeIgnored: options?.includeIgnored})
                : this.options.onRequestFiles?.(query, options) ?? Promise.resolve([])}));
    }

    private agentFlow(): boolean { return this.config.target?.kind === 'flow' || this.selectedExecutor()?.execution?.kind === 'flow'; }
    private targetIssue(): string | undefined {
        return this.callTargets && !this.config.agentId.startsWith('remote:') && !this.config.settings.flowId
            ? this.callTargets.issue(this.config.target) : agentUnavailableReason(this.selectedExecutor());
    }
    cancelPendingSend(): void {this.endVoiceTurn(); this.dictation.reset(); this.flowPreparation?.abort(); ++this.targetPickerGeneration; this.agentPopup?.hide(); this.contextPicker?.invalidate();}

    private refreshConnectionStatus(): void {
        this.connectionReadiness?.update(this.requiresConnection(), this.connectionLoadState, this.connectionTier.getIssue(), this.sendBtn);
        this.applyAvailability();
    }

    setConfig(config: Partial<IChatInputConfig>): void {
        config = this.prepareConfigChange(config);
        this.config = this.mergeConfig(this.config, config);
        if (!this.config.target && !this.config.settings.flowId) this.config.target = this.callTargets?.initial(this.config.agentId);
        this.syncUIFromConfig();
        this.syncContext();
        this.imageSettings?.refresh(); this.attachmentMgr?.images.refresh();

        if (config.agentId && config.agentId !== this.currentAgentId) {
            this.currentAgentId = config.agentId;
            this.updateAgentTrigger();
        }
        if (config.draftToken !== undefined) this.restoreDraftToken(config.draftToken);
    }

    private prepareConfigChange(config: Partial<IChatInputConfig>): Partial<IChatInputConfig> {
        const executorChanged = !!config.agentId && config.agentId !== this.config.agentId;
        const targetChanged = Object.hasOwn(config, 'target') && !sameTargetRef(config.target, this.config.target);
        if (Object.hasOwn(config, 'context') && !sameInputContextDraft(config.context, this.config.context)) ++this.textRevision;
        if (executorChanged || targetChanged) this.flowPreparation?.abort();
        return executorChanged && !Object.hasOwn(config, 'target') ? {...config, target: undefined} : config;
    }

    getConfig(): IChatInputConfig {
        this.syncConfigFromUI();
        return {
            draftToken: this.currentDraftToken(),
            text: this.config.text,
            agentId: this.config.agentId,
            target: this.config.target ? {...this.config.target} : undefined,
            input: structuredClone(this.config.input),
            context: structuredClone(this.config.context),
            settings: { ...this.config.settings },
        };
    }

    private currentDraftToken(): string {
        const basis = this.currentDraftBasis();
        if (this.draftBasis !== undefined && basis !== this.draftBasis) this.draftToken = randomUUID();
        this.draftBasis = basis; return this.draftToken;
    }
    private currentDraftBasis(): string {
        const {revision: _revision, ...input} = this.config.input ?? {revision: undefined};
        return canonicalJson({text: this.textarea.value, agentId: this.config.agentId, target: this.config.target,
            input: this.config.input ? input : undefined, context: this.config.context, settings: draftSettings(this.config.settings),
            files: this.files.map(file => ({id: draftFileId(file), name: file.name, type: file.type, size: file.size,
                imageRevision: knownImageFileState(file)?.revision}))});
    }
    private restoreDraftToken(token?: string): void {
        if (token === undefined) return;
        if (!validDraftToken(token)) throw Object.assign(new Error(t('chatInput.attachments.draftInvalid')), {code: 'DRAFT_IDENTITY_INVALID'});
        this.draftToken = token; this.draftBasis = this.currentDraftBasis();
    }

    restoreInput(text: string, agentId?: string): void {
        if (text) {
            this.config.text = text;
            this.textarea.value = text;
            this.getDraftRevision();
            this.adjustTextareaHeight();
        }
        if (agentId) {
            this.config.agentId = agentId;
            this.currentAgentId = agentId;
            this.updateAgentTrigger();
        }
        this.textarea.focus();
        this.textarea.selectionStart = this.textarea.selectionEnd = this.textarea.value.length;
    }

    focus(): void {
        this.textarea?.focus();
    }

    refreshAgents(agents: ExecutorOption[], validateAgentId: (id: string) => string): boolean {
        const currentAgentId = this.config.agentId;
        this.updateExecutors(agents);

        const validatedId = this.config.target ? currentAgentId : validateAgentId(currentAgentId);
        const changed = validatedId !== currentAgentId;

        if (changed) {
            this.config.agentId = validatedId;
            this.currentAgentId = validatedId;
            this.config.settings.modelTier = 'auto';
            this.connectionTier.setModelTier('auto');
            this.updateActiveBadges();
        }

        this.updateAgentTrigger();
        return changed;
    }

    /** Draft target changes preserve input, attachments and independent model settings. */
    setExecutorChoices(agents: ExecutorOption[], selectedId: string): void {
        this.agentPopup?.hide(); this.updateExecutors(agents); this.selectAgent(selectedId);
    }

    appendDraft(input: {text: string; files: File[]}): void {
        const text = [this.getConfig().text, input.text].filter(Boolean).join('\n\n');
        this.restoreDraft(text, input.files, this.config.agentId);
    }

    updateTokenStats(stats: import('../../domain/types').TokenStats | null): void {
        this.tokenMeterPlugin?.update(stats);
    }

    /**
     * Inline tool output panel — appears above the textarea, inside the ChatInput.
     * Replaces any previous output so the panel shows only the latest command.
     * Dismissed by the × button or when the user sends an agent message.
     */
    showToolOutput(cmd: string, output: string, success: boolean): void {
        this.toolOutput.show(cmd, output, success);
    }

    clearToolOutput(): void {
        this.toolOutput.clear();
    }

    showInteraction(request: ChatInputInteraction, respond: (reply: InteractionReply) => Promise<void>): void {
        this.interactionPanel.show(request, respond);
    }

    clearInteraction(interactionId?: string): void { this.interactionPanel.clear(interactionId); }

    /** Rebind a prepared conversation without replacing text, files, focus or DOM. */
    checkpoint(): () => void {
        const options = this.options, plugins = [...this.plugins];
        return () => {
            this.pluginRegistry.replace(plugins, true); this.adopt(options);
        };
    }
    adopt(options: ChatInputOptions): void {
        this.dictation.reset();
        const hadFiles = !!(this.options.onRequestFiles || this.options.onRequestReferences);
        this.options = options;
        this.surface.update({extensions: options.inputExtensions});
        this.bindCallTargets();
        if ((options.onRequestFiles || options.onRequestReferences) && !hadFiles) this.registerMentions();
        this.executionMode.configure(options.executionModeInfo, options.maxAgentExchanges);
        if (options.initialAgents) {
            this.agentPopup?.hide(); this.updateExecutors(options.initialAgents);
            this.config.agentId = options.initialAgents.some(agent => agent.id === this.config.agentId)
                ? this.config.agentId : options.initialConfig?.agentId ?? options.initialAgents[0]?.id ?? 'default';
            this.currentAgentId = this.config.agentId;
        }
        this.attachBtn.hidden = options.attachments === false;
        this.fileInput.accept = options.attachmentAccept ?? '';
        if (options.attachmentHint) this.attachBtn.title = options.attachmentHint;
        this.syncUIFromConfig(); this.syncContext(); this.applyAvailability(); void this.refreshConnections();
    }

    destroy(): void {
        this.surface.destroy();
        ++this.textRevision;
        this.contextPicker?.destroy();
        this.callTargets?.dispose();
        this.flowPreparation?.abort();
        this.nativeModels.destroy();
        try {this.pluginRegistry.destroy();} catch {console.error('Input plugin cleanup failed', {code: 'INPUT_PLUGIN_DISPOSAL_FAILED'});}
        window.removeEventListener('resize', this.resizeInput);
        window.visualViewport?.removeEventListener('resize', this.resizeInput);
        delete this.container.dataset.editorComposing;
        this.connectionsDisposed = true;
        this.connectionLoadRevision++;
        this.skillModal?.hide(); this.skillPanel = undefined;
        this.interactionPanel.clear();
        if (this.outsideClickHandler) {
            document.removeEventListener('click', this.outsideClickHandler);
            this.outsideClickHandler = null;
        }
        this.destroyPopups();
        this.connectionTier.destroy();
        this.connectionReadiness.destroy();
        this.executionMode.destroy();
        this.attachmentMgr?.destroy();
        this.helpPanel.destroy();
        this.container.innerHTML = '';
        this.files = [];
    }

    private destroyPopups(): void {
        this.agentPopup?.destroy(); this.agentPopup = null;
        this.promptPopup?.destroy(); this.promptPopup = null;
    }

    // ================================================================
    // 内部实现（与原始代码一致，省略重复部分）
    // ================================================================

    private mergeConfig(base: IChatInputConfig, partial: Partial<IChatInputConfig>): IChatInputConfig {
        return {
            text: partial.text ?? base.text,
            agentId: partial.agentId ?? base.agentId,
            target: Object.hasOwn(partial, 'target') ? structuredClone(partial.target) : base.target,
            input: Object.hasOwn(partial, 'input') ? structuredClone(partial.input) : base.input,
            context: Object.hasOwn(partial, 'context') ? structuredClone(partial.context) : base.context,
            settings: { ...base.settings, ...(partial.settings || {}) },
        };
    }

    private render(): void {
        this.container.innerHTML = ChatInputTemplates.renderMain();
        this.bindElements();
        this.updateHistoryDisplay();

        this.attachmentMgr = new AttachmentManager({
            container: this.container,
            fileInput: this.fileInput,
            attachmentContainer: this.attachmentContainer,
            textarea: this.textarea,
            inputWrapper: this.inputWrapper,
            attachBtn: this.attachBtn,
            ocr: this.options.ocr,
            onRequestFiles: (query: string) => this.options.onRequestFiles?.(query) ?? Promise.resolve([]),
            getLoading: () => this.loading,
            canAttach: () => this.canAttach(),
            getFiles: () => this.files,
            setFiles: (f) => { this.files = f; if (!this.restoringRecovery) this.options.onDraftChange?.(this.getConfig(), [...f]); },
            notifyConfigChange: () => this.notifyConfigChange(),
            getImageResize: () => resolveChatImageResize(this.config.settings.imageResize, this.agents.find(agent => agent.id === this.config.agentId)?.imageProcessing?.resize),
            setImageResize: resize => {this.config.settings.imageResize = resize; this.notifyConfigChange();},
            onImageStateChange: () => {this.applyAvailability(); this.attachmentMgr?.renderAttachments();},
            flushFiles: () => this.options.flushDraft?.() ?? Promise.resolve(),
            persistFiles: this.options.persistImageFiles,
        });
    }

    private bindElements(): void {
        const q = <T extends HTMLElement>(sel: string): T =>
            this.container.querySelector(sel) as T;

        this.textarea = q('.llm-input__textarea');
        this.sendBtn = q('.llm-input__btn--send');
        this.stopBtn = q('.llm-input__btn--stop');
        this.attachBtn = q('.llm-input__btn--attach');
        this.settingsBtn = q('.llm-input__btn--settings');
        this.webSearchQuickBtn = q('.llm-input__btn--websearch');
        this.moreBtn = q('.llm-input__btn--more');

        // Agent Picker combobox elements
        this.agentPickerBtn = q('.llm-input__agent-trigger');
        this.agentIconEl = q('.llm-input__agent-icon');
        this.agentNameEl = q('.llm-input__agent-name');
        this.agentMetaEl = q('.llm-input__agent-meta');

        // Prompt picker elements (in toolbar)
        this.promptPickerWrapper = q('.llm-input__prompt-picker-wrapper');
        this.promptPickerBtn = q('.llm-input__prompt-picker');

        this.historySlider = q('.llm-input__history-slider');
        this.historyValue = this.container.querySelector('.llm-input__history-value');
        this.streamToggle = q('.llm-input__stream-toggle');
        this.settingsPanel = q('.llm-input__settings-panel');
        this.flowIdInput = q('.llm-input__flow-id');
        const independent = q<HTMLButtonElement>('[data-independent-call]');
        independent.hidden = !this.options.onIndependentSend;
        independent.addEventListener('click', () => {void this.triggerSend(true);});
        this.branchModeSelect = q('.llm-input__branch-mode');
        this.retentionModeSelect = q('.llm-input__retention-mode');
        this.fileInput = q('.llm-input__file-input');
        this.attachmentContainer = q('.llm-input__attachments');
        this.inputWrapper = q('.llm-input__field-wrapper');

        // Session profile
        this.systemPromptAppendInput = this.container.querySelector('.llm-input__system-prompt-append') as HTMLTextAreaElement;
    }

    private bindSurface(): void {
        this.surface = createInputSurface(this.textarea, {
            features: {voiceInput: true, submit: true}, voice: this.voiceOptions(),
            submitButton: this.sendBtn, extensions: this.options.inputExtensions, enter: 'chat',
            onSubmit: () => {void this.triggerSend();},
            beforeKey: event => {
                if (event.key !== 'Escape' || !this.helpPanel.isVisible) return this.pluginRegistry.key(event);
                event.preventDefault();
                this.hideHelp();
                return true;
            },
            onChange: value => {
                if (!this.transcribingVoice) {this.endVoiceTurn(); this.dictation.stopAutomatic();}
                this.getDraftRevision();
                this.adjustTextareaHeight();
                this.config.text = value;
                this.applyAvailability();
                this.notifyConfigChange();
                if (this.helpPanel.isVisible && value.length > 0) this.hideHelp();
                this.pluginRegistry.input(value, this.textarea.selectionStart);
            },
        });
        this.sendBtn.before(this.surface.actions);
        this.container.querySelector('.llm-input__toolbar')!.after(this.surface.feedback);
    }

    private bindEvents(): void {
        this.bindToolbarMenus();
        this.container.querySelector('.llm-input__btn--switch-target')?.addEventListener('click', () => { void this.switchExecutionTarget(); });
        for (const selector of ['.llm-input__btn--configure-agent', '.llm-input__flow-configure']) {
            this.container.querySelector(selector)?.addEventListener('click', () => {
                if (this.loading) return;
                this.closeToolbarMenus(); this.options.onConfigureExecutor?.();
            });
        }
        this.webSearchQuickBtn?.addEventListener('click', () => {
            const next = !(this.config.settings.webSearchEnabled ?? true);
            this.config.settings.webSearchEnabled = next;
            this.syncWebSearchUI(next);
            this.notifyConfigChange();
        });
        this.flowIdInput?.addEventListener('input', () => {
            this.config.settings.flowId = this.flowIdInput.value.trim() || undefined;
            this.syncExecutionMode();
            this.notifyConfigChange();
        });
        this.branchModeSelect?.addEventListener('change', () => {
            this.config.settings.branchMode =
                this.branchModeSelect.value === 'fork' ? 'fork' : 'continue';
            this.notifyConfigChange();
        });
        this.retentionModeSelect?.addEventListener('change', () => {
            this.config.settings.retentionMode =
                this.retentionModeSelect.value === 'temporary'
                    ? 'temporary'
                    : 'persistent';
            this.notifyConfigChange();
        });
        this.bindSurface();
        this.textarea.addEventListener('focus', () => { this.container.dataset.editorComposing = 'true'; this.pluginRegistry.focus(); });
        this.textarea.addEventListener('blur', () => {
            delete this.container.dataset.editorComposing;
            this.pluginRegistry.blur();
        });

        this.textarea.addEventListener('paste', (e) => this.attachmentMgr.handlePaste(e));

        this.stopBtn.addEventListener('click', () => this.options.onStop());
        this.attachBtn.addEventListener('click', () => this.attachmentMgr.toggleAddMenu(
            (anchor, opts) => new PopupPanel(anchor, opts)
        ));
        this.settingsBtn.addEventListener('click', () => { this.closeToolbarMenus(); this.toggleSettings(); });
        this.moreBtn?.addEventListener('click', event => { event.stopPropagation(); this.closeToolbarMenus(); this.toggleHelp(); });

        this.container.querySelector('.llm-input__settings-close')
            ?.addEventListener('click', () => this.toggleSettings(false));

        this.fileInput.addEventListener('change', () => {
            if (this.options.attachments !== false && this.fileInput.files) {
                this.attachmentMgr.addFiles(Array.from(this.fileInput.files));
                this.fileInput.value = '';
            }
        });

        // Attachment chips use event delegation: one listener on the persistent
        // container, dispatched by selector. Re-rendering innerHTML never rebinds.
        delegate(this.attachmentContainer, 'click', '.llm-input__remove-btn', ({ event, index }) => {
            event.stopPropagation();
            if (Number.isNaN(index)) return;
            this.files.splice(index, 1);
            this.attachmentMgr.images.refresh(); this.attachmentMgr.renderAttachments(); this.notifyConfigChange();
        });
        delegate(this.attachmentContainer, 'click', '.llm-input__ocr-btn', ({ event, index }) => {
            event.stopPropagation();
            if (Number.isNaN(index)) return;
            this.attachmentMgr.ocrImage(this.files[index], index);
        });
        delegate(this.attachmentContainer, 'click', '.llm-input__ocr-all-btn:not([data-ocr-configure])', ({ event }) => {
            event.stopPropagation();
            this.attachmentMgr.ocrAllImages();
        });

        this.bindSettingsEvents();
        this.attachmentMgr.bindDragEvents();
        this.bindOutsideClickHandler();

        // 初始化插件系统（放在所有事件绑定之后）
        this.initPluginSystem();
    }

    private syncModelReasoning(caps: import('@nestos/driver-llm/contracts').ReasoningCapabilities | undefined, identity: string, selected: boolean): void {
        const select = this.container.querySelector<HTMLSelectElement>('.llm-input__reasoning-select');
        if (!select) return;
        if (selected && this.reasoningIdentity && this.reasoningIdentity !== identity) {
            this.reasoningPreferences.set(this.reasoningIdentity, { effort: this.config.settings.reasoningEffort, thinking: this.config.settings.thinkingEnabled });
            const saved = this.reasoningPreferences.get(identity);
            this.config.settings.reasoningEffort = saved?.effort ?? 'auto'; this.config.settings.thinkingEnabled = saved?.thinking;
        }
        this.reasoningIdentity = identity;
        const options: HTMLOptionElement[] = [];
        if (caps?.canDisable !== false) options.push(new Option(t('thinking.effort.off'), 'off'));
        options.push(new Option(t('thinking.effort.auto'), 'auto'), ...(caps?.efforts ?? []).map(option => new Option(option.label ?? option.id, option.id)));
        select.replaceChildren(...options);
        const row = select.closest<HTMLElement>('.llm-input__setting-row')!; row.hidden = !caps; row.style.display = caps ? '' : 'none';
        const desired = this.config.settings.thinkingEnabled === false ? 'off' : (this.config.settings.reasoningEffort ?? 'auto');
        select.value = [...select.options].some(option => option.value === desired) ? desired : 'auto';
        select.disabled = !caps || (caps.canDisable === false && !caps.efforts.length);
    }

    private bindSettingsEvents(): void {
        // Agent Picker combobox — popup handled by PopupPanel
        this.agentPickerBtn.addEventListener('click', () => this.toggleAgentPicker());

        // Prompt picker — popup handled by PopupPanel
        this.promptPickerBtn?.addEventListener('click', () => { this.closeToolbarMenus(); this.togglePromptPicker(); });

        this.historySlider.addEventListener('input', () => {
            this.config.settings.historyLength = parseInt(this.historySlider.value);
            this.updateHistoryDisplay();
            this.updatePresetButtons();
            this.updateActiveBadges();
        });

        this.historySlider.addEventListener('change', () => {
            this.notifyConfigChange();
        });

        this.streamToggle.addEventListener('change', () => {
            // Block Mode checked → streaming disabled
            this.config.settings.streamMode = !this.streamToggle.checked;
            this.updateStreamToggleLabel();
            this.updateActiveBadges();
            this.notifyConfigChange();
        });

        const reasoningSelect = this.container.querySelector('.llm-input__reasoning-select') as HTMLSelectElement | null;
        reasoningSelect?.addEventListener('change', () => {
            const val = reasoningSelect.value;
            if (val === 'off') {
                this.config.settings.thinkingEnabled = false;
                this.config.settings.reasoningEffort = undefined;
            } else {
                this.config.settings.thinkingEnabled = true;
                this.config.settings.reasoningEffort = val;
            }
            this.notifyConfigChange();
        });

        this.container.querySelectorAll('.llm-input__preset-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const value = parseInt((e.currentTarget as HTMLElement).dataset.history || '-1');
                this.historySlider.value = value.toString();
                this.config.settings.historyLength = value;
                this.updateHistoryDisplay();
                this.updatePresetButtons();
                this.updateActiveBadges();
                this.notifyConfigChange();
            });
        });

        this.container.querySelectorAll('.llm-input__badge-clear').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const clearType = (e.currentTarget as HTMLElement).dataset.clear;
                this.clearSetting(clearType as 'history' | 'stream');
            });
        });

        // Session profile — system prompt append
        this.systemPromptAppendInput?.addEventListener('input', () => {
            this.config.settings.systemPromptAppend = this.systemPromptAppendInput.value.trim() || undefined;
            this.notifyConfigChange();
        });
    }

    private bindOutsideClickHandler(): void {
        this.outsideClickHandler = (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            for (const menu of this.container.querySelectorAll<HTMLDetailsElement>('.llm-input__toolbar details[open]')) {
                if (!menu.contains(target)) menu.open = false;
            }
            if (this.settingsExpanded) {
                if (!this.settingsPanel.contains(target) && !this.settingsBtn.contains(target)) {
                    this.toggleSettings(false);
                }
            }
        };
        document.addEventListener('click', this.outsideClickHandler);
    }

    // ================================================================
    // 发送
    // ================================================================

    restoreDraft(text: string, files: File[], agentId: string, token?: string): void {
        const restoring = this.restoringRecovery; this.restoringRecovery = true;
        try {this.restoreInput(text, agentId); this.attachmentMgr.addFiles(files); this.restoreDraftToken(token);}
        finally {this.restoringRecovery = restoring;}
        if (!restoring) this.notifyConfigChange();
    }
    getDraftFiles(): File[] { return [...this.files]; }
    restoreDraftFiles(files: readonly File[], token?: string): void {
        this.files = [...files]; this.attachmentMgr.renderAttachments(); this.restoreDraftToken(token);
    }

    captureRecovery(): unknown {
        if (!this.attachmentMgr.canRecover() || this.submitting || this.checkingConnection || this.container.querySelector('.llm-input__interaction'))
            throw Object.assign(new Error(t('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
        return {config: structuredClone(this.getConfig()), files: [...this.files],
            start: this.textarea.selectionStart, end: this.textarea.selectionEnd};
    }
    restoreRecovery(snapshot: unknown): void {
        const state = snapshot as {config: IChatInputConfig; files: File[]; start: number; end: number};
        // Keep server-owned execution constraints from the freshly opened conversation.
        const {executionMode, executionModeLocked, flowId, flowRevision} = this.getConfig().settings;
        this.restoringRecovery = true;
        try {
            this.files = [];
            this.setConfig({...state.config, settings: {...state.config.settings, executionMode, executionModeLocked, flowId, flowRevision}});
            this.restoreDraft(state.config.text, state.files, state.config.agentId, state.config.draftToken);
            this.textarea.setSelectionRange(state.start, state.end);
        } finally {this.restoringRecovery = false;}
    }

    private async selectFlowCommand(): Promise<boolean> {
        if (!this.options.flowCommandSelectsTarget || this.config.agentId.startsWith('remote:')) return true;
        const text = this.textarea.value, revision = this.getDraftRevision();
        const match = text.trim().match(/^\/flow\s+("(?:\\.|[^"\\])*"|\S+)(?:\s+([\s\S]*))?$/);
        if (!match) return true;
        try {
            await this.callTargets?.refreshCurrent();
            if (this.connectionsDisposed || revision !== this.getDraftRevision() || text !== this.textarea.value) return false;
            const selected = this.callTargets?.namedFlow(match[1].startsWith('"') ? JSON.parse(match[1]) : match[1]);
            if (!selected) throw new Error(t('flow.launch.invalid'));
            this.flowPreparation?.abort(); this.config.input = undefined;
            this.config.settings.flowId = undefined; this.config.settings.flowRevision = undefined; this.config.settings.flowParameters = undefined;
            this.config.target = {...selected.target}; this.config.agentId = ''; this.currentAgentId = '';
            this.textarea.value = '/run' + (match[2] ? ' ' + match[2] : '');
            this.textarea.dispatchEvent(new Event('input', {bubbles: true}));
            this.updateAgentTrigger(); this.options.onExecutorChange?.(''); this.notifyConfigChange();
            return true;
        } catch (error) {Toast.error(error instanceof Error ? error.message : t('flow.launch.invalid')); return false;}
    }

    private async triggerSend(independent = false): Promise<void> {
        if (!this.submittingVoice) {this.endVoiceTurn(); this.dictation.reset();}
        if (independent && (!this.options.onIndependentSend || !this.config.target || this.config.context || this.config.agentId.startsWith('remote:')
            || isCommandInput(this.textarea.value.trim()) || isDirectCommandInput(this.textarea.value.trim()))) {Toast.error(t('callable.independent.unsupported')); return;}
        if (!this.inputAvailable() || this.checkingConnection || this.submitting > 0 && !this.independentQueryAvailable()) return;
        if (this.options.flowCommandSelectsTarget && !this.config.agentId.startsWith('remote:')
            && /^\/flow\s/.test(this.textarea.value.trim()) && !await this.selectFlowCommand()) return;
        const text = this.textarea.value.trim();
        if (/^\/run(?:\s|$)/.test(text) && !this.agentFlow()) {Toast.error(t('flow.source.selectFlow')); return;}
        const unavailable = this.targetIssue();
        if (unavailable && !isDirectCommandInput(text) && !text.startsWith('/')) { Toast.error(unavailable); return; }
        if (!text && this.files.length === 0 && !this.agentFlow() && !this.config.settings.flowId) return;
        if (this.loading && !this.canQueue() && !this.canQuery() && !this.independentQueryAvailable() && !/^\/(flow|cancel|approve|resume)(?:\s|$)/.test(text)) return;

        if (this.config.agentId.startsWith('remote:')) { if (this.pluginRegistry.beforeRemoteSend(text)) await this.submitDraft(text, independent); return; }

        // ✨ before 钩子
        if (!/^\/run(?:\s|$)/.test(text) && !this.pluginRegistry.beforeSend(text)) return;
        if (unavailable && !isDirectCommandInput(text)) {Toast.error(unavailable); return;}

        if (this.requiresConnection() && !isDirectCommandInput(text) && !await this.checkConnectionBeforeSend(text)) return;

        await this.submitDraft(text, independent);
    }

    private async submitDraft(text: string, independent = false): Promise<void> {
        if (this.attachmentMgr.images.busy) return;
        const send = {...this.captureSubmission(text), independent};
        ++this.submitting; this.applyAvailability();
        try {
            if (!await this.prepareSubmission(send)) return;
            if (!await this.deliverSubmission(send)) return;
            this.completeSubmission(send);
        } catch (error) { if (this.agentFlow()) Toast.error(error instanceof Error ? error.message : t('agent.execution.unavailable')); }
        finally { --this.submitting; if (!this.connectionsDisposed) this.applyAvailability(); }
    }

    private captureSubmission(text: string): ComposerSubmission {
        const executor = this.config.agentId, remote = executor.startsWith('remote:');
        return {text, submitted: this.textarea.value, executor, remote, files: [...this.files], target: structuredClone(this.config.target),
            draftScope: this.draftScope,
            revision: this.getDraftRevision(), context: structuredClone(this.config.context), scope: structuredClone(this.options.contextScope?.()),
            overrides: remote ? undefined : this.buildOverrides()};
    }

    private async prepareSubmission(send: ComposerSubmission): Promise<boolean> {
        if (!await this.prepareFlowSubmission(send.text, send.files, send.executor, send.submitted, send.revision, send.overrides)) return false;
        if (!await this.prepareContextSubmission(send.text, send.context, send.target, send.revision)) return false;
        if (!isDirectCommandInput(send.text) && sameTargetRef(this.config.input?.target, send.target)) send.arguments = structuredClone(this.config.input);
        send.preparedToken = this.currentDraftToken(); await this.options.flushDraft?.();
        return !this.connectionsDisposed && send.preparedToken === this.currentDraftToken() && this.submissionDestinationMatches(send);
    }

    private async deliverSubmission(send: ComposerSubmission): Promise<boolean> {
        if (send.preparedToken !== this.currentDraftToken()) return false;
        const {text, files, executor, overrides, target} = send;
        const deliver = send.independent ? this.options.onIndependentSend : this.options.onSend;
        if (!deliver) return false;
        return (target ? await deliver(text, files, executor, overrides, target)
            : await deliver(text, files, executor, overrides)) !== false;
    }

    private completeSubmission(send: ComposerSubmission): void {
        if (send.target?.kind !== 'flow' && !send.overrides?.flowId && (send.remote || !isDirectCommandInput(send.text))) this.recordExecutor(send.executor);
        if (this.connectionsDisposed) return;
        if (this.voiceTurn) this.voiceTurn.accepted = true;
        this.consumeSubmission(send);
        if (send.remote) return;
        this.notifyConfigChange(); this.clearToolOutput();
        this.pluginRegistry.afterSend(send.text, send.executor);
    }

    private consumeSubmission(send: ComposerSubmission): void {
        if (!sameInputContextDraft(send.context, this.config.context) || !this.submissionDestinationMatches(send)) return;
        if (send.arguments && sameInputDraft(send.arguments, this.config.input)) this.config.input = undefined;
        const unchanged = this.getDraftRevision() === send.revision && this.textarea.value === send.submitted && sameTargetRef(send.target, this.config.target);
        this.clearSubmittedInput(send.files, unchanged);
        if (!isDirectCommandInput(send.text)) this.config.context = undefined;
    }

    private submissionDestinationMatches(send: ComposerSubmission): boolean {
        if (send.draftScope !== this.draftScope) return false;
        if (send.context) return this.contextDestinationMatches(send.context);
        if (!send.scope) return sameTargetRef(send.target, this.config.target);
        return sameContextScope(send.scope, this.options.contextScope?.()) && sameTargetRef(send.target, this.config.target);
    }

    private contextDestinationMatches(context?: InputContextDraft): boolean {
        if (!context) return true;
        return !!this.options.contextOptions && sameContextScope(context, this.options.contextScope?.())
            && sameTargetRef(context.target, this.config.target);
    }

    private async prepareContextSubmission(text: string, captured: InputContextDraft | undefined, target: TargetRef | undefined, revision: number): Promise<boolean> {
        if (isDirectCommandInput(text)) return true;
        if (captured && !await this.contextPicker?.prepare()) return false;
        return !this.connectionsDisposed && sameInputContextDraft(captured, this.config.context)
            && sameTargetRef(target, this.config.target) && revision === this.getDraftRevision();
    }

    private async prepareFlowSubmission(text: string, files: File[], executor: string, submitted: string, revision: number, overrides?: ChatOverrides): Promise<boolean> {
        if (!this.agentFlow() || isDirectCommandInput(text)) return true;
        if (!this.options.prepareAgentFlow && !this.options.prepareCallTarget) throw new Error(t('agent.execution.unavailable'));
        const preparation = this.flowPreparation = new AbortController();
        const target = this.config.target, choice = this.callTargets?.find(target);
        const stored = this.config.input, published = choice?.input;
        const compatible = !published || stored?.signature.id === published.flowId && stored.signature.revision === published.revision && stored.signature.digest === published.digest;
        const draft = {text, files, ...(target && compatible && sameTargetRef(stored?.target, target) ? {input: structuredClone(stored)} : {})};
        const values = target?.kind === 'flow' && choice
            ? await this.options.prepareCallTarget!(choice, preparation.signal, draft)
            : await this.options.prepareAgentFlow!(this.selectedExecutor()!, preparation.signal, draft);
        if (!values || preparation.signal.aborted || this.connectionsDisposed || executor !== this.config.agentId
            || revision !== this.getDraftRevision() || this.textarea.value !== submitted || !sameTargetRef(target, this.config.target)) return false;
        Object.assign(overrides!, values);
        if (target) this.rememberArguments(values, target, text);
        delete overrides!.flowId; delete overrides!.flowRevision;
        return true;
    }

    private rememberArguments(values: AgentFlowSubmission, target: TargetRef, text: string): void {
        this.config.input = {revision: (this.config.input?.revision ?? 0) + 1, target: {...target}, targetId: target.id,
            signature: {...values.flowExpectedSignature}, json: JSON.stringify(values.flowParameters), composerText: text};
        this.notifyConfigChange();
    }

    private recordExecutor(id: string): void {
        try { this.options.executorUsage?.record(id); }
        catch (error) { console.error('[ChatInput] Failed to record executor usage', error); }
    }

    private async checkConnectionBeforeSend(text: string): Promise<boolean> {
        const selection = JSON.stringify([this.config.agentId, this.config.settings]);
        this.checkingConnection = true; this.applyAvailability();
        try {
            const revision = this.connectionLoadRevision + 1;
            await this.loadConnections();
            return !this.connectionsDisposed && !this.connectionReadiness.blocked && (!this.loading || this.canQueue())
                && revision === this.connectionLoadRevision
                && this.availability.canSend && this.textarea.value.trim() === text
                && selection === JSON.stringify([this.config.agentId, this.config.settings]);
        } finally { this.checkingConnection = false; this.applyAvailability(); }
    }

    openConnectionPicker(): void { this.connectionTier.openConnPicker(); }

    private submitting = 0;
    acceptSubmittedDraft(text: string, files: File[], revision?: number, context?: InputContextDraft): void {
        if (this.connectionsDisposed || !sameInputContextDraft(context, this.config.context) || !this.contextDestinationMatches(context)) return;
        this.clearSubmittedInput(files, (revision === undefined || this.getDraftRevision() === revision) && this.textarea.value.trim() === text.trim());
        this.config.context = undefined; this.syncContext();
    }
    private clearSubmittedInput(files: File[], clearText: boolean): void {
        if (clearText) { this.textarea.value = ''; this.config.text = ''; this.getDraftRevision(); }
        this.files = this.files.filter(file => !files.includes(file));
        this.attachmentMgr.images.refresh(); this.attachmentMgr.renderAttachments(); this.adjustTextareaHeight();
    }

    private buildOverrides(): ChatOverrides {
        const overrides: ChatOverrides = { executionMode: this.config.settings.executionMode ?? 'chat' };
        if (this.config.context) overrides.harnessConversation = structuredClone(this.config.context.selection);
        if (this.config.settings.connectionId) overrides.connectionId = this.config.settings.connectionId;
        // 'auto' means no override — only pass an explicit tier
        const tier = this.config.settings.modelTier;
        if (tier && tier !== 'auto') overrides.modelTier = tier as ModelTier;
        if (this.config.settings.historyLength !== -1) overrides.historyLength = this.config.settings.historyLength;
        if (this.config.settings.temperature !== undefined) overrides.temperature = this.config.settings.temperature;
        if (!this.config.settings.streamMode) overrides.streamMode = false;
        this.buildModelOverrides(overrides); this.buildFlowOverrides(overrides);
        return overrides;
    }

    private buildModelOverrides(overrides: ChatOverrides): void {
        const effort = this.config.settings.reasoningEffort;
        if (effort && effort !== 'auto') {
            overrides.reasoningEffort = effort;
        }
        // Thinking toggle (undefined=auto, true=force on, false=force off)
        if (this.config.settings.thinkingEnabled !== undefined) {
            overrides.thinkingEnabled = this.config.settings.thinkingEnabled;
        }
        // Web search toggle (undefined=auto → provider 自动决策，true=强制开，false=强制关)
        if (this.config.settings.webSearchEnabled !== undefined) {
            overrides.webSearchEnabled = this.config.settings.webSearchEnabled;
        }
        // Session profile — system prompt append
        if (this.config.settings.systemPromptAppend) {
            overrides.systemPromptAppend = this.config.settings.systemPromptAppend;
        }
    }

    private buildFlowOverrides(overrides: ChatOverrides): void {
        if (this.config.settings.flowId) overrides.flowId = this.config.settings.flowId;
        if (this.config.settings.flowRevision !== undefined) {
            overrides.flowRevision = this.config.settings.flowRevision;
        }
        if (this.config.settings.flowParameters) {
            overrides.flowParameters = this.config.settings.flowParameters;
        }
        if (this.config.settings.branchMode === 'fork') overrides.branchMode = 'fork';
        if (this.config.settings.retentionMode === 'temporary') overrides.retentionMode = 'temporary';

    }

    // ================================================================
    // 连接加载
    // ================================================================

    async refreshConnections(): Promise<void> {
        await this.loadConnections();
    }

    selectFlow(flowId: string, revision: number, parameters?: Record<string, JsonValue>): void {
        this.config.target = undefined;
        this.config.settings.flowId = flowId;
        this.config.settings.flowRevision = revision;
        this.config.settings.flowParameters = parameters;
        if (this.flowIdInput) this.flowIdInput.value = flowId;
        this.syncExecutionMode();
        this.notifyConfigChange();
        this.focus();
    }

    private async loadConnections(): Promise<void> {
        if (!this.options.onRequestConnections) return;
        const revision = ++this.connectionLoadRevision;
        if (this.connectionLoadState === 'failed') this.connectionLoadState = 'loading';
        this.refreshConnectionStatus();
        try {
            const connections = await this.options.onRequestConnections();
            if (!this.connectionsDisposed && revision === this.connectionLoadRevision) {
                this.connectionLoadState = 'ready'; this.connectionTier.setConnections(connections);
                this.refreshConnectionStatus();
            }
        } catch (e) {
            if (this.connectionsDisposed || revision !== this.connectionLoadRevision) return;
            this.connectionLoadState = 'failed'; this.refreshConnectionStatus();
            console.error('[ChatInput] Failed to load connections:', e);
        }
    }

    // ================================================================
    // UI 同步
    // ================================================================

    private canAttach(): boolean {
        return this.options.attachments !== false && (!this.config.agentId.startsWith('remote:') || this.options.attachments === true
            || !!this.agents.find(agent => agent.id === this.config.agentId)?.attachmentKinds?.length);
    }
    private syncRemoteControls(): void {
        this.imageSettings?.refresh(); this.attachmentMgr?.images.refresh();
        const remote = this.config.agentId.startsWith('remote:');
        this.connectionTier?.setAgentDefaultConnectionId(remote ? undefined : this.selectedExecutor()?.modelDefaults?.chat);
        const flow = !remote && (!!this.config.settings.flowId || this.agentFlow());
        this.container.classList.toggle('llm-input--remote', remote);
        for (const selector of ['.llm-input__model-trigger', '.llm-input__btn--websearch', '.llm-input__active-settings']) {
            for (const element of this.container.querySelectorAll<HTMLElement>(selector)) element.hidden = remote || flow;
        }
        this.container.querySelector<HTMLElement>('.llm-input__agent-picker')!.hidden = !!this.config.settings.flowId && !this.callTargets;
        const supportsModels = remote && !!this.options.nativeModels && !!this.agents.find(agent => agent.id === this.config.agentId)?.supportsModels;
        const selected = this.config.settings.nativeModelSelection;
        this.nativeModels?.setBinding(this.config.agentId, supportsModels, selected?.executorId === this.config.agentId ? selected : undefined);
        this.container.querySelector<HTMLElement>('.llm-input__execution-source')!.hidden = !remote || supportsModels;
        const flowButton = this.container.querySelector<HTMLButtonElement>('.llm-input__flow-configure')!;
        flowButton.hidden = !this.config.settings.flowId; flowButton.disabled = this.loading || !this.options.onConfigureExecutor;
        const configure = this.container.querySelector<HTMLButtonElement>('.llm-input__btn--configure-agent')!;
        configure.hidden = remote || !!this.config.settings.flowId || !this.options.onConfigureExecutor; configure.disabled = this.loading;
        this.container.querySelector<HTMLElement>('.llm-input__btn--switch-target')!.hidden = !this.options.onSwitchExecutionTarget;
        this.attachBtn.hidden = !this.canAttach();
        this.settingsBtn.hidden = flow;
        for (const element of this.settingsPanel.querySelectorAll<HTMLElement>('[data-local-settings]')) element.hidden = remote;
        if (flow) this.toggleSettings(false);
        if (remote || flow) this.connectionTier?.hidePopups();
        if (this.connectionTier) this.refreshConnectionStatus();
    }
    private async switchExecutionTarget(): Promise<void> {
        if (!this.options.onSwitchExecutionTarget || this.switchingTarget) return;
        this.switchingTarget = true; this.closeToolbarMenus();
        const button = this.container.querySelector<HTMLButtonElement>('.llm-input__btn--switch-target')!;
        button.disabled = true;
        try { await this.options.onSwitchExecutionTarget({text: this.getConfig().text, files: [...this.files]}); }
        catch (error) { Toast.error(error instanceof Error ? error.message : String(error)); }
        finally { this.switchingTarget = false; button.disabled = false; }
    }
    private syncExecutionMode(): void {
        this.syncRemoteControls();
        this.executionMode?.update({ mode: this.config.settings.executionMode, flow: Boolean(this.config.settings.flowId) || this.agentFlow(),
            loading: this.loading, locked: this.config.settings.executionModeLocked, remote: this.config.agentId.startsWith('remote:') });
    }

    private syncUIFromConfig(): void {
        if (this.textarea) {
            if (this.textarea.value !== this.config.text) {this.textarea.value = this.config.text; this.getDraftRevision();}
            this.adjustTextareaHeight();
        }
        this.syncExecutionMode();
        if (this.agentPickerBtn) this.updateAgentTrigger();
        this.connectionTier.setSelection(this.config.settings.connectionId, this.config.settings.modelTier ?? 'auto');
        if (this.flowIdInput) this.flowIdInput.value = this.config.settings.flowId ?? '';
        if (this.branchModeSelect) this.branchModeSelect.value = this.config.settings.branchMode ?? 'continue';
        if (this.retentionModeSelect) this.retentionModeSelect.value = this.config.settings.retentionMode ?? 'persistent';
        if (this.historySlider) {
            this.historySlider.value = (this.config.settings.historyLength ?? -1).toString();
            this.updateHistoryDisplay();
            this.updatePresetButtons();
        }
        if (this.streamToggle) {
            // Block Mode toggle is inverted: checked = block mode = streaming disabled
            this.streamToggle.checked = !(this.config.settings.streamMode ?? true);
            this.updateStreamToggleLabel();
        }
        // Sync unified thinking choice from persisted settings.
        const reasoningSelect = this.container.querySelector('.llm-input__reasoning-select') as HTMLSelectElement | null;
        if (reasoningSelect) {
            const desired = this.config.settings.thinkingEnabled === false ? 'off' : (this.config.settings.reasoningEffort ?? 'auto');
            if ([...reasoningSelect.options].some(option => option.value === desired)) reasoningSelect.value = desired;
        }
        this.syncWebSearchUI(this.config.settings.webSearchEnabled ?? true);
        if (this.systemPromptAppendInput) {
            this.systemPromptAppendInput.value = this.config.settings.systemPromptAppend ?? '';
        }
        this.updateActiveBadges();
        this.refreshConnectionStatus();
    }

    private syncConfigFromUI(): void {
        this.config.text = this.textarea?.value || '';
        this.config.agentId = this.currentAgentId;
        this.config.settings.connectionId = this.connectionTier.getConnectionId();
        // modelTier is kept in-memory; pills don't have a native value to read
        this.config.settings.historyLength = parseInt(this.historySlider?.value || '-1');
        this.config.settings.streamMode = !(this.streamToggle?.checked ?? false);
        this.config.settings.systemPromptAppend = this.systemPromptAppendInput?.value.trim() || undefined;
    }

    /** Sync web search button state in the options menu. */
    private syncWebSearchUI(active: boolean): void {
        if (this.webSearchQuickBtn) {
            this.webSearchQuickBtn.dataset.active = String(active);
            this.webSearchQuickBtn.setAttribute('aria-pressed', String(active));
        }
    }

    private adjustTextareaHeight(): void {
        resizeMessageInput(this.textarea);
    }

    // ================================================================
    // 设置面板
    // ================================================================

    private toggleSettings(show?: boolean): void {
        this.settingsExpanded = show ?? !this.settingsExpanded;
        this.settingsPanel.style.display = this.settingsExpanded ? 'block' : 'none';
        this.settingsBtn.classList.toggle('active', this.settingsExpanded);

        if (this.settingsExpanded) {
            this.settingsPanel.classList.add('llm-input__settings-panel--entering');
            requestAnimationFrame(() => {
                this.settingsPanel.classList.remove('llm-input__settings-panel--entering');
            });

        }
    }

    private clearSetting(type: 'history' | 'stream'): void {
        switch (type) {
            case 'history':
                this.historySlider.value = '-1';
                this.config.settings.historyLength = -1;
                this.updateHistoryDisplay();
                this.updatePresetButtons();
                break;
            case 'stream':
                this.streamToggle.checked = false; // uncheck = streaming (not block mode)
                this.config.settings.streamMode = true;
                this.updateStreamToggleLabel();
                break;
        }
        this.updateActiveBadges();
        this.notifyConfigChange();
    }

    private updateHistoryDisplay(): void {
        if (!this.historyValue) return; // element removed in new template; presets show state
        const value = this.config.settings.historyLength;
        if (value === -1) this.historyValue.textContent = 'Unlimited';
        else if (value === 0) this.historyValue.textContent = 'None';
        else this.historyValue.textContent = `${value} messages`;
    }

    private updatePresetButtons(): void {
        const value = this.config.settings.historyLength;
        this.container.querySelectorAll('.llm-input__preset-btn').forEach(btn => {
            const btnValue = parseInt((btn as HTMLElement).dataset.history || '-1');
            btn.classList.toggle('active', btnValue === value);
        });
    }

    private updateStreamToggleLabel(): void {
        const label = this.container.querySelector('.llm-input__toggle-label');
        if (label) label.textContent = this.config.settings.streamMode ? 'Enabled' : 'Disabled';
    }

    private closeToolbarMenus(): void {
        for (const menu of this.container.querySelectorAll<HTMLDetailsElement>('.llm-input__toolbar details[open]')) menu.open = false;
    }

    private bindToolbarMenus(): void {
        const toolbar = this.container.querySelector('.llm-input__toolbar')!;
        toolbar.addEventListener('keydown', event => {
            const key = event as KeyboardEvent;
            const menu = (key.target as Element).closest<HTMLDetailsElement>('details[open]');
            if (key.key !== 'Escape' || !menu) return;
            key.preventDefault();
            menu.open = false;
            menu.querySelector('summary')?.focus();
        });
        for (const menu of toolbar.querySelectorAll<HTMLDetailsElement>('details')) {
            menu.addEventListener('toggle', () => {
                if (!menu.open) return;
                for (const other of toolbar.querySelectorAll<HTMLDetailsElement>('details[open]')) {
                    if (other !== menu) other.open = false;
                }
                this.connectionTier.hidePopups();
                this.agentPopup?.hide();
                this.promptPopup?.hide();
            });
        }
    }

    // ── Help panel ────────────────────────────────────────────────────────────

    /**
     * 显示内嵌帮助面板。
     *
     * 帮助内容根据当前配置动态生成：
     * - 基础分区：键盘快捷键、slash 命令列表
     * - @mention 分区：当 onRequestFiles 回调已注入时显示
     */
    showHelp(): void {
        this.helpPanel.show();
    }

    private hideHelp(): void {
        this.helpPanel.hide();
    }

    private toggleHelp(): void {
        this.helpPanel.toggle();
    }

    // ── Skill management ─────────────────────────────────────────────────────

    /**
     * 刷新 Skill 列表（由 Shell 注入 skills 数据或内部主动拉取）。
     *
     * Shell 在 kernel 可用时调用此方法传入最新 skill 列表；
     * 也可在用户点击 Refresh 按钮时由内部调用 onRequestSkills 回调。
     */
    refreshSkills(skills: SkillInfo[]): void {
        this.skillPanel?.refresh(skills);
    }

    /** The explicit /skills command opens a separate manager. */
    showSkillSettings(): void {
        if (this.skillModal) return;
        this.toggleSettings(false);
        const id = 'skills-' + randomUUID();
        const modal = new Modal(t('chatSettings.skills'), `<div id="${id}">${ChatInputTemplates.renderSkillsSetting()}</div>`, {
            onCancel: () => { if (this.skillModal === modal) { this.skillModal = undefined; this.skillPanel = undefined; } },
        });
        this.skillModal = modal; modal.show();
        this.skillPanel = new SkillPanel(document.getElementById(id)!, {
            onConfigureCapabilities: this.options.onConfigureCapabilities ? () => { modal.hide(); this.options.onConfigureCapabilities?.(); } : undefined,
            onRequestSkills: this.options.onRequestSkills,
            onRequestMcpApproval: this.options.onRequestMcpApproval,
            onLoadSkill: this.options.onLoadSkill, onUnloadSkill: this.options.onUnloadSkill,
        });
        void this.skillPanel.reload();
    }

    private updateActiveBadges(): void {
        const activeContainer = this.container.querySelector('.llm-input__active-settings') as HTMLElement;
        const streamBadge = this.container.querySelector<HTMLElement>('.llm-input__active-badge[data-type="stream"]');
        const historyBadge = this.container.querySelector<HTMLElement>('.llm-input__active-badge[data-type="history"]');
        if (!activeContainer) return;
        let hasActive = false;

        if (!this.config.settings.streamMode) {
            if (streamBadge) streamBadge.style.display = 'inline-flex';
            hasActive = true;
        } else if (streamBadge) { streamBadge.style.display = 'none'; }

        if (this.config.settings.historyLength !== -1) {
            const text = historyBadge?.querySelector('.llm-input__badge-text');
            if (text) {
                text.textContent = this.config.settings.historyLength === 0
                    ? t('chatSettings.fresh') : t('chatInput.historyCount', { count: this.config.settings.historyLength ?? -1 });
            }
            if (historyBadge) historyBadge.style.display = 'inline-flex';
            hasActive = true;
        } else if (historyBadge) { historyBadge.style.display = 'none'; }

        activeContainer.style.display = hasActive ? 'flex' : 'none';
        this.settingsBtn.classList.toggle('has-overrides', hasActive);
    }

    private notifyConfigChange(): void {
        if (this.restoringRecovery) return;
        this.imageSettings?.refresh(); this.attachmentMgr?.images.refresh();
        const config = this.getConfig();
        this.syncContext();
        this.options.onDraftChange?.(config, [...this.files]);
        const settingsJson = JSON.stringify({agentId: config.agentId, target: config.target, input: config.input, context: config.context, settings: config.settings});
        if (settingsJson === this.lastNotifiedSettings) return;
        this.lastNotifiedSettings = settingsJson;
        this.options.onConfigChange?.(config);
    }

    private syncContext(): void {
        this.contextPicker?.update({scope: this.options.contextScope?.(), target: this.config.target, draft: this.config.context,
            overrides: {executionMode: this.config.settings.executionMode ?? 'chat', systemPromptAppend: this.config.settings.systemPromptAppend}});
    }

    // ================================================================
    // 执行器/模型 UI
    // ================================================================

    private initExecutors(): void {
        const agents = this.options.initialAgents?.length
            ? this.options.initialAgents
            : [{ id: 'default', name: 'Assistant', category: 'System' }];
        this.updateExecutors(agents);
    }

    private updateExecutors(executors: ExecutorOption[]): void {
        this.agents = executors;
        this.updateAgentTrigger();
    }

    // ── Agent Picker methods ──────────────────────────────────────────────────

    private bindCallTargets(): void {
        this.callTargets?.dispose(); this.callTargets = undefined;
        if (!this.options.requestCallTargets) {this.config.target = undefined; return;}
        this.callTargets = new WorkspaceCallTargets(() => this.options.requestCallTargets!(), () => {
            if (!this.config.target && !this.config.agentId.startsWith('remote:') && !this.config.settings.flowId) {
                const initial = this.callTargets?.initial(this.config.agentId);
                if (initial) this.config.target = {...initial};
            }
            this.updateAgentTrigger();
            this.syncContext();
        });
        void this.callTargets.refresh();
    }

    refreshCallTargets(): Promise<void> {return this.callTargets?.refresh() ?? Promise.resolve();}

    private async openCallTargetPicker(): Promise<void> {
        this.connectionTier.hidePopups();
        const catalog = this.callTargets, generation = ++this.targetPickerGeneration;
        await catalog?.refreshCurrent();
        if (this.connectionsDisposed || this.callTargets !== catalog || generation !== this.targetPickerGeneration) return;
        const remote = this.buildAgentItems().filter(item => item.id.startsWith('remote:'));
        this.getOrCreateAgentPopup().show([...(catalog?.items() ?? []), ...remote], {onSelect: item => {
            const selected = catalog?.select(item.id);
            if (!selected) {this.selectAgent(item.id); return;}
            this.flowPreparation?.abort();
            this.config.settings.flowId = undefined; this.config.settings.flowRevision = undefined; this.config.settings.flowParameters = undefined;
            this.config.target = {...selected.target};
            this.config.agentId = selected.target.kind === 'agent' ? selected.target.id : '';
            this.currentAgentId = this.config.agentId;
            this.updateAgentTrigger(); this.options.onExecutorChange?.(this.config.agentId); this.notifyConfigChange();
        }});
    }

    private getOrCreateAgentPopup(): PopupPanel {
        if (!this.agentPopup) {
            this.agentPopup = new PopupPanel(this.agentPickerBtn, {locale: getLocale(), positionAnchor: this.agentPickerBtn.closest<HTMLElement>('.llm-input') ?? undefined,
                showSearch: true,
                maxVisible: Number.POSITIVE_INFINITY,
                groupFilterLabel: this.callTargets ? t('chatInput.allTargets') : undefined,
                searchPlaceholder: t(this.callTargets ? 'chatInput.searchTargets' : 'chatInput.searchAssistants'),
                emptyText: t(this.callTargets ? 'chatInput.noTargets' : 'chatInput.noAssistants'),
                animated: true,
            });
        }
        return this.agentPopup;
    }

    private openAgentPicker(): void {
        if (this.callTargets) { void this.openCallTargetPicker(); return; }
        this.connectionTier.hidePopups();
        const popup = this.getOrCreateAgentPopup();
        popup.show(this.buildAgentItems(), {
            onSelect: (item) => this.selectAgent(item.id),
        });
    }

    private toggleAgentPicker(): void {
        const popup = this.getOrCreateAgentPopup();
        if (popup.isVisible) popup.hide();
        else this.openAgentPicker();
    }

    /** Convert agents list to PopupItem[] for the picker. */
    private buildAgentItems(): PopupItem[] {
        const categories = [...new Set(this.agents.map(agent => agent.category))];
        const ordered = [...this.agents].sort((a, b) => categories.indexOf(a.category) - categories.indexOf(b.category)
            || (this.options.executorUsage?.lastUsed(b.id) ?? 0) - (this.options.executorUsage?.lastUsed(a.id) ?? 0));
        return ordered.map(a => {
            return {
                id: a.id,
                label: a.name,
                icon: a.icon ?? ENTITY_ICONS.agent,
                description: agentUnavailableReason(a) ?? a.description,
                disabled: a.availability?.status === 'disabled',
                group: a.category,
                searchText: a.category,
            };
        });
    }

    /** Select an agent from the picker. */
    private selectAgent(id: string): void {
        if (agentUnavailableReason(this.agents.find(agent => agent.id === id))) return;
        this.flowPreparation?.abort();
        this.config.target = this.callTargets?.initial(id);
        this.config.agentId = id;
        this.currentAgentId = id;
        this.updateAgentTrigger();
        this.options.onExecutorChange?.(id);
        this.notifyConfigChange();
    }

    /** Update trigger button text/icon/meta from current agentId. */
    private updateAgentTrigger(): void {
        const agent = this.callTargets?.find(this.config.target) ?? this.agents.find(a => a.id === this.config.agentId);
        if (!this.agentNameEl) return;
        const label = t(this.callTargets ? 'chatInput.selectTarget' : 'chatInput.selectAgent');
        this.agentPickerBtn.title = label;
        this.agentPickerBtn.setAttribute('aria-label', label);
        if (agent) {
            this.agentIconEl.textContent = agent.icon ?? ENTITY_ICONS.agent;
            this.agentNameEl.textContent = agent.name;
            const meta = 'target' in agent ? (agent.target.kind === 'flow' ? t('callable.target.flow') : t('callable.target.agent')) : agent.category ?? '';
            this.agentMetaEl.textContent = meta;
            this.agentMetaEl.style.display = meta ? '' : 'none';
        } else {
            this.agentIconEl.textContent = ENTITY_ICONS.agent;
            this.agentNameEl.textContent = t('flow.history.assistant');
            this.agentMetaEl.textContent = '';
            this.agentMetaEl.style.display = 'none';
        }
        this.updatePromptPickerVisibility(); this.syncExecutionMode(); this.updateAgentNotice();
    }

    private updateAgentNotice(): void {
        if (!this.agentNotice) {
            this.agentNotice = document.createElement('p'); this.agentNotice.dataset.agentUnavailable = '';
            this.agentNotice.className = 'llm-input__connection-notice'; this.agentNotice.setAttribute('role', 'status');
            this.container.querySelector('.llm-input__connection-notice')?.after(this.agentNotice);
        }
        const reason = this.targetIssue();
        const notice = reason ?? this.callTargets?.notice();
        this.agentNotice.textContent = notice ?? ''; this.agentNotice.hidden = !notice;
        if (reason) this.flowPreparation?.abort();
        this.applyAvailability();
    }

    // ── Prompt Picker methods ─────────────────────────────────────────────────

    /** Current agent's preset prompts (empty when none configured). */
    private getCurrentPrompts(): import('@nestos/llm-tasks/contracts').PromptPreset[] {
        const agent = this.agents.find(a => a.id === this.config.agentId);
        return agent?.defaultPrompts ?? [];
    }

    /** Show/hide the prompt picker pill based on whether the agent has presets. */
    private updatePromptPickerVisibility(): void {
        if (!this.promptPickerWrapper) return;
        const hasPrompts = this.getCurrentPrompts().length > 0;
        this.promptPickerWrapper.style.display = hasPrompts ? '' : 'none';
        if (!hasPrompts) this.promptPopup?.hide();
    }

    private getOrCreatePromptPopup(): PopupPanel {
        if (!this.promptPopup) {
            this.promptPopup = new PopupPanel(this.container.querySelector('.llm-input__options > summary')!, {locale: getLocale(), positionAnchor: this.container.querySelector('.llm-input__options > summary')!.closest<HTMLElement>('.llm-input') ?? undefined,
                maxVisible: 12,
                showSearch: true,
                searchPlaceholder: 'Search prompts...',
                emptyText: 'No preset prompts',
                animated: true,
            });
        }
        return this.promptPopup;
    }

    private openPromptPicker(): void {
        this.agentPopup?.hide();
        this.connectionTier.hidePopups();
        const popup = this.getOrCreatePromptPopup();
        popup.show(this.buildPromptItems(), {
            onSelect: (item) => this.selectPrompt(parseInt(item.id, 10)),
        });
    }

    private togglePromptPicker(): void {
        const popup = this.getOrCreatePromptPopup();
        if (popup.isVisible) popup.hide();
        else this.openPromptPicker();
    }

    /** Convert preset prompts to PopupItem[] (id = index). */
    private buildPromptItems(): PopupItem[] {
        return this.getCurrentPrompts().map((p, i) => ({
            id: String(i),
            label: p.name || `Prompt ${i + 1}`,
            icon: CHAT_ICONS.edit,
            description: p.prompt.replace(/\s+/g, ' ').slice(0, 60),
            searchText: `${p.name} ${p.prompt}`,
        }));
    }

    /** Insert the selected preset prompt into the textarea at the cursor. */
    private selectPrompt(index: number): void {
        const prompt = this.getCurrentPrompts()[index]?.prompt;
        if (!prompt) return;
        this.pluginCtx?.insertAtCursor(prompt);
        this.config.text = this.textarea.value;
        this.notifyConfigChange();
        this.textarea.focus();
    }

}
