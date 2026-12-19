import type {ApplicationBackend, StartupModule, StartupModules, StartupReader, StartupSelection} from '@nestos/app-contracts/services';
import {createNestosLlmPresets} from '@nestos/kernel-adapters/llm/presets';
import {FSError} from '@nestos/vfs-core';
import {createNestosFlowLibrary} from '../presets/flow-library';
import {readSection} from './startup-section';

const menu = 'nestos_assistant_menu_v1';
function assistant(backend: ApplicationBackend, unread?: number): StartupReader<'assistant'> {
    const required = async () => {
        if (unread !== undefined) return {unread};
        if (!backend.events?.notificationSummary) throw new FSError('ECAPABILITY', 'Notification summary unavailable');
        return {unread: (await backend.events.notificationSummary()).unread};
    };
    return {required, full: async () => {
        if (!backend.assistantOverview || !backend.events) throw new FSError('ECAPABILITY', 'Assistant unavailable');
        const [count, overview, notifications, documents] = await Promise.all([required(), backend.assistantOverview(),
            backend.events.listNotifications(), backend.readUiDocuments([menu])]);
        return {...count, overview, notifications, document: documents[menu]};
    }};
}
const empty = async () => ({});
const flows: StartupReader<'flows'> = {required: empty, full: async () => ({library: createNestosFlowLibrary()})};
const templates: StartupReader<'templates'> = {required: empty, full: async () => ({
    files: {agent: JSON.stringify(createNestosLlmPresets().agents, null, 2)},
})};

export function validateModules(selection: StartupSelection): void {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
        Object.entries(selection).some(([key, level]) => !['assistant', 'flows', 'templates'].includes(key)
            || level !== 'required' && level !== 'full')) throw new FSError('EINVAL', 'Invalid startup module');
}

export async function readStartupModules(backend: ApplicationBackend, selection: StartupSelection,
    operationId: string, unread?: number): Promise<StartupModules> {
    validateModules(selection);
    const readers = {assistant: assistant(backend, unread), flows, templates};
    const entries = await Promise.all((Object.keys(selection) as StartupModule[]).map(async key => {
        const level = selection[key]!;
        const section = await readSection(operationId, key + '.' + level, async () => ({level, data: await readers[key][level]()}));
        return [key, section] as const;
    }));
    return Object.fromEntries(entries);
}
