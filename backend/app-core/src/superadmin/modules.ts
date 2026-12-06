import {createKanbanModule, createMailModule, createMailMaterialModule, createMaterialReportModule, createNoteModule, SuperadminPluginRegistry,
    type SuperadminReadTool} from '@nestos/superadmin';
import type {SuperadminService} from './service';
import {recoverKanbanQuery} from './kanban-scope';

type ModuleSources = Pick<SuperadminService, 'noteActivity' | 'readMailArchive' | 'exportMailMaterials' | 'summarizeMail' | 'summarizeMaterials' | 'kanbanActivity'>;

const modules = [
    createNoteModule<ModuleSources>((sources, query, signal) => sources.noteActivity(query, signal)),
    createMailModule<ModuleSources>((sources, query, signal, execution) => sources.readMailArchive(query, signal, execution.sessionId)),
    createMailMaterialModule<ModuleSources>((sources, query, signal, execution) => sources.exportMailMaterials(query, signal, execution),
        (sources, query, signal, execution) => sources.summarizeMail(query, signal, execution)),
    createMaterialReportModule<ModuleSources>((sources, query, signal, execution) => sources.summarizeMaterials(query, signal, execution)),
    createKanbanModule<ModuleSources>((sources, query, signal) => sources.kanbanActivity(query, signal), recoverKanbanQuery),
];

export const superadminModuleTools = new SuperadminPluginRegistry<SuperadminReadTool<ModuleSources>>(modules).tools;

export function superadminModuleInstructions(allowedToolIds: readonly string[]): string[] {
    const allowed = new Set(allowedToolIds);
    return modules.flatMap(module => module.tools?.some(tool => allowed.has(tool.id)) ? module.instructions ?? [] : []);
}
