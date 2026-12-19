import {ACTION_ICONS, createModuleLogger, getLocale, randomUUID, ROOM_AVATARS, t, type LocaleKey} from '@nestos/common';
import type {RoomPresentation} from '@nestos/llm-ui/rooms';
import {roomRoleGroups, roomRoles, roomTemplates, upgradeRoomRoles} from './catalog';

import {diagnoseDictation, loadChatRendering, presentChatButton} from '@nestos/llm-ui-adapter/independent';

const log = createModuleLogger('room-markdown');

async function mountMarkdown(host: HTMLElement, initialContent: string, editable: boolean) {
    const operationId = randomUUID(), started = performance.now();
    const metadata = () => ({operationId, stage: editable ? 'edit' : 'preview', durationMs: Math.round(performance.now() - started)});
    try {
        const {createMDxEditor} = await import('@nestos/mdx-adapter');
        const editor = await createMDxEditor(host, {
            initialContent, initialMode: editable ? 'edit' : 'render', readOnly: !editable,
            scrollMode: 'host', contentFormat: 'markdown', htmlPolicy: 'literal',
            plugins: ['editor:core', 'mermaid', 'mathjax', 'plantuml'],
        });
        log.debug('room.markdown', {...metadata(), result: 'success'});
        return editor;
    } catch (error) {
        log.warn('room.markdown', {...metadata(), result: 'failure', code: error instanceof TypeError ? 'TYPE_ERROR' : 'EDITOR_INIT_FAILED'});
        throw error;
    }
}

async function copyMarkdown(text: string): Promise<void> {
    const operationId = randomUUID(), started = performance.now();
    const metadata = () => ({operationId, stage: 'clipboard', durationMs: Math.round(performance.now() - started)});
    try {
        await navigator.clipboard.writeText(text);
        log.debug('room.copyMarkdown', {...metadata(), result: 'success'});
    } catch (error) {
        const code = !navigator.clipboard ? 'CLIPBOARD_UNAVAILABLE'
            : error instanceof DOMException && error.name === 'NotAllowedError' ? 'CLIPBOARD_DENIED' : 'CLIPBOARD_WRITE_FAILED';
        log.warn('room.copyMarkdown', {...metadata(), result: 'failure', code});
        throw error;
    }
}

const profileKey = 'nestos.room.memberProfiles.v2';
let memoryProfiles: unknown;

export function roomPresentation(): RoomPresentation {
    const builtinRoles = roomRoles();
    return {
        locale: getLocale(),
        presentButton: presentChatButton,
        showMemberOutputLimit: false,
        onDictationDiagnostic: diagnoseDictation,
        loadRendering: loadChatRendering,
        markdown: mountMarkdown,
        copyMarkdown,
        copyIcon: ACTION_ICONS.copy,
        translate: (key, params) => key === 'room.error.default' && params?.code === 'DEADLINE_EXCEEDED'
            ? t('room.operationTimedOut') : t(key as LocaleKey, params),
        avatars: ROOM_AVATARS,
        roleGroups: roomRoleGroups(),
        builtinRoles,
        templates: roomTemplates(builtinRoles),
        profiles: {
            read() {
                try {
                    const value = localStorage.getItem(profileKey);
                    return value === null ? memoryProfiles : upgradeRoomRoles(JSON.parse(value), builtinRoles);
                } catch {return memoryProfiles;}
            },
            write(value) {
                memoryProfiles = value;
                try {localStorage.setItem(profileKey, JSON.stringify(value));}
                catch { /* The in-memory value is available when storage is blocked. */ }
            },
        },
    };
}
