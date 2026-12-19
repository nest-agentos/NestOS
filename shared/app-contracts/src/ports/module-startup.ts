import type {AssistantOverview} from './assistant';
import type {ApplicationEvents} from './events';
import type {FlowDraft} from '@nestos/llm-flow/contracts';
import type {StartupReadSection} from './startup-read';

export type StartupLevel = 'required' | 'full';
export interface StartupData {
    assistant: {
        required: {unread: number};
        full: {unread: number; overview: AssistantOverview; notifications: Awaited<ReturnType<ApplicationEvents['listNotifications']>>; document?: unknown};
    };
    flows: {required: Record<string, never>; full: {library: FlowDraft[]}};
    templates: {required: Record<string, never>; full: {files: Readonly<Record<string, string>>}};
}
export type StartupModule = keyof StartupData;
export type StartupSelection = Partial<Record<StartupModule, StartupLevel>>;
export type StartupModules = {[K in StartupModule]?: StartupReadSection<{
    [L in StartupLevel]: {level: L; data: StartupData[K][L]}
}[StartupLevel]>};
export type StartupReader<K extends StartupModule> = {
    [L in StartupLevel]: () => Promise<StartupData[K][L]>
};
