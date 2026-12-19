import {type OcrControls} from '@nestos/app-contracts/services';

import { OcrAccess } from './ocr-access';
import {lazyResource} from '../lifecycle/lazy-resource';
import type { OcrService } from '@nestos/app-contracts/services';
import type { NavigationRequest } from '@nestos/common';
import { type IAgentManagementService } from '@nestos/kernel-adapters/contracts';
import type {EditorTarget} from '@nestos/ui-common-adapter';

export interface OcrConfigurationControls extends OcrControls {
    documentService(): Promise<OcrService>;
    dispose(): Promise<void>;
    deletionImpact(targets: readonly EditorTarget[]): Promise<string>;
}
export function createOcrControls(load: () => Promise<OcrService>, agents: IAgentManagementService,
    navigate: (request: NavigationRequest) => Promise<void>): OcrConfigurationControls {
    const resource = new OcrAccess(load, agents);
    const actions = lazyResource(async () => (await import('./ocr-actions')).mountOcrControls(resource, agents, navigate), () => {});
    return {
        documentService: () => resource.get(),
        subscribe: listener => resource.subscribe(listener),
        label: async () => (await resource.get()).label(),
        reviewImage: async (...args) => (await actions.get()).reviewImage!(...args),
        readSettings: async () => (await actions.get()).readSettings(),
        saveSettings: async value => (await actions.get()).saveSettings(value),
        openSettings: async target => (await actions.get()).openSettings(target),
        configure: async () => (await actions.get()).configure(),
        recognize: async (...args) => (await actions.get()).recognize(...args),
        deletionImpact: async targets => (await actions.get()).deletionImpact(targets),
        dispose: async () => {await actions.close(); await resource.close();},
    };
}
