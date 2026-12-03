import {createKanbanModule, createMailModule, createNoteModule, SuperadminPluginRegistry,
    type SuperadminReadTool} from '@nestos/superadmin';
import type {SuperadminService} from './service';
import {recoverKanbanQuery} from './kanban-scope';

type ModuleSources = Pick<SuperadminService, 'noteActivity' | 'readMailArchive' | 'kanbanActivity'>;

const modules = [
    createNoteModule<ModuleSources>((sources, query, signal) => sources.noteActivity(query, signal)),
    createMailModule<ModuleSources>((sources, query, signal) => sources.readMailArchive(query, signal)),
    createKanbanModule<ModuleSources>((sources, query, signal) => sources.kanbanActivity(query, signal), recoverKanbanQuery),
];

export const superadminModuleTools = new SuperadminPluginRegistry<SuperadminReadTool<ModuleSources>>(modules).tools;

export function superadminModuleInstructions(allowedToolIds: readonly string[]): string[] {
    const allowed = new Set(allowedToolIds);
    return modules.flatMap(module => module.tools?.some(tool => allowed.has(tool.id)) ? module.instructions ?? [] : []);
}
