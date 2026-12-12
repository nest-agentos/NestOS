import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {KanbanClient} from '@nestos/kanban/contracts';
import type {SettingsFactoryOptions} from './settingsFactory';

type HarnessPorts = Pick<ApplicationBackend,
    'readKanbanHarnessDefaults' | 'saveKanbanHarnessDefaults' | 'readKanbanHarnessModels' |
    'readDreamHarnessDefaults' | 'saveDreamHarnessDefaults' | 'readDreamHarnessModels'>;

type Sections = Pick<SettingsFactoryOptions, 'modelDefaultsSection' | 'dreamDefaultsSection'>;

/** Keep optional settings panels and their reads behind tab activation. */
export function harnessSettingsSections(ports: HarnessPorts, kanban?: KanbanClient): Sections {
    const sections: Sections = {};
    if (kanban?.boardSettings && ports.readKanbanHarnessDefaults && ports.saveKanbanHarnessDefaults) {
        const defaults = {
            readKanbanHarnessDefaults: ports.readKanbanHarnessDefaults.bind(ports),
            readKanbanHarnessModels: ports.readKanbanHarnessModels?.bind(ports),
            saveKanbanHarnessDefaults: ports.saveKanbanHarnessDefaults.bind(ports),
        };
        sections.modelDefaultsSection = async container =>
            (await import('../editors/harness/kanban-defaults')).mountKanbanHarnessSettings(container, kanban, defaults);
    }
    if (ports.readDreamHarnessDefaults && ports.saveDreamHarnessDefaults) {
        const defaults = {
            readDreamHarnessDefaults: ports.readDreamHarnessDefaults.bind(ports),
            readDreamHarnessModels: ports.readDreamHarnessModels?.bind(ports),
            saveDreamHarnessDefaults: ports.saveDreamHarnessDefaults.bind(ports),
        };
        sections.dreamDefaultsSection = async container =>
            (await import('../editors/harness/dream-defaults')).mountDreamHarnessSettings(container, defaults);
    }
    return sections;
}
