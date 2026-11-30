import {getLocale, resolveRoomAvatar, t} from '@nestos/common';
import {createChatView, createOperationLedger, type ChatMessage, type ChatView, type ConversationActions,
    type ConversationSnapshot} from '@nestos/llm-ui';
import {ChatProjection, presentChatMention} from '@nestos/llm-ui-adapter/independent';
import type {RoomMention, RoomMessage, RoomReferencePreview, RoomView} from '@nestos/app-contracts/services';
import {element, errorText} from './controls';
import {RoomReferencePicker} from './reference-preview';

const speakerPart = 'room.speaker';

export class RoomChat {
    private readonly source: ChatProjection;
    private view?: ChatView;
    private disposed = false;
    private visible = true;
    private references?: RoomReferencePicker;
    constructor(roomId: string, refresh: () => Promise<void>, private readonly report: (error: unknown) => void) {
        this.source = new ChatProjection('room:' + roomId, report, refresh);
    }
    async mount(container: HTMLElement, actions: {
        send(text: string, operationId: string, referenceDigest?: string): Promise<RoomView>;
        pause(executionRef: string, operationId: string): Promise<RoomView>;
        read(operationId: string): Promise<RoomView>;
        mentions(query: string): Promise<RoomMention[]>;
        preview(text: string): Promise<RoomReferencePreview>;
    }): Promise<void> {
        const references = this.references = new RoomReferencePicker(actions.preview, this.report);
        const dispatch: ConversationActions = {
            send: (input, {operationId}) => this.dispatch(operationId, () => actions.send(input.text, operationId, references.digest(input.text))),
            cancel: (executionRef, {operationId}) => this.dispatch(operationId, () => actions.pause(executionRef, operationId)),
            reconcile: async operationId => {
                const result = await actions.read(operationId);
                return result.operationAccepted ? {operationId, status: 'accepted'} : {operationId, status: 'unknown', message: t('room.receiptUnknown')};
            },
        };
        const view = await createChatView(container, {source: this.source, actions: dispatch, operations: createOperationLedger(),
            locale: getLocale(), translate: key => key === 'inputPlaceholder' ? t('room.message') : key === 'cancel' ? t('room.pause') : undefined,
            searchResources: async (query, {signal}) => {
                const candidates = await actions.mentions(query);
                if (signal.aborted) return [];
                return [...candidates.map(presentChatMention),
                    ...(!query ? (['file', 'session', 'artifact'] as const).map(kind => ({id: kind, label: t(`room.mention.${kind}`), insertText: '@' + kind + ':'})) : [])];
            },
            mountComposerStart: (host, context) => references.toolbar(host, context),
            onError: this.report, renderers: {[speakerPart]: (host, part) => {
                const payload = typeof part.data === 'object' && part.data ? part.data as {label?: string; avatar?: string} : {label: String(part.data)};
                const wrap = element('span');
                wrap.className = 'room__speaker';
                if (payload.avatar) {
                    const meta = resolveRoomAvatar(payload.avatar);
                    const icon = element('span', meta.icon);
                    icon.className = 'room__speaker-avatar';
                    icon.style.setProperty('--room-avatar-color', meta.color);
                    wrap.append(icon);
                }
                wrap.append(element('strong', payload.label ?? ''));
                host.append(wrap);
                return {destroy: () => wrap.remove()};
            }}});
        if (this.disposed) await view.destroy();
        else {this.view = view; view.setActive(this.visible);}
    }
    update(room: RoomView): void {
        this.source.publish(projectRoom(room));
    }
    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) this.references?.hide();
        this.view?.setActive(visible);
    }
    async destroy(): Promise<void> {
        this.disposed = true;
        this.references?.destroy();
        await this.view?.destroy();
    }
    private async dispatch(operationId: string, run: () => Promise<RoomView>) {
        try {
            await run();
            return {operationId, status: 'accepted' as const};
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            if (typeof code !== 'string' || !code.startsWith('ROOM_')) throw error;
            return {operationId, status: 'rejected' as const, code, message: errorText(error)};
        }
    }
}

function projectRoom(room: RoomView): Omit<ConversationSnapshot, 'conversationId' | 'viewId' | 'revision'> {
    const running = room.reason === 'running', stopping = room.reason === 'stopping';
    const allowed: ConversationSnapshot['allowed'][number][] = [];
    if (room.reason !== 'unverified') allowed.push('send');
    if (running || stopping) allowed.push('cancel');
    const avatars = new Map(room.settings.members.map((member, index) => [member.alias.toLowerCase(), resolveRoomAvatar(member.avatar, index).id]));
    return {
        title: room.settings.title, messages: room.messages.map(message => projectMessage(message, avatars)), interactions: [], allowed,
        loading: false, execution: running || stopping ? 'running' : room.reason === 'unverified' ? 'unknown' : 'idle',
        executionRef: room.activeOperationId, submissionMode: 'send', connection: 'online', hasEarlier: false,
        composerIndicators: [{id: 'room-budget', label: t('room.tokenBudget'),
            value: `${room.usedTokens}/${room.settings.tokenBudget}`, progress: Math.min(1, room.usedTokens / room.settings.tokenBudget)},
            {id: 'room-turns', label: t('room.maxTurns'), value: `${room.turns}/${room.settings.maxTurns}`,
                progress: Math.min(1, room.turns / room.settings.maxTurns)}],
    };
}

function projectMessage(message: RoomMessage, avatars: Map<string, string>): ChatMessage {
    const human = message.speaker === 'user';
    const avatar = avatars.get(message.speaker.toLowerCase());
    return {id: message.id, revision: 0, role: human ? 'user' : 'assistant', state: 'complete',
        ...(human ? {acceptance: 'confirmed', submissionId: message.id} : {}),
        parts: [...(human ? [] : [{kind: 'extension' as const, id: 'speaker', type: speakerPart,
            data: {label: '@' + message.speaker, ...(avatar ? {avatar} : {})}}]),
            {kind: 'markdown', id: 'text', text: message.text}]};
}
