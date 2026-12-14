import {type OcrSettingsState,type OcrControls} from '@nestos/app-contracts/services';

import { OcrAccess } from './ocr-access';
import { editOcrPrompt } from './ocr-prompt-dialog';
import type { OcrService } from '@nestos/app-contracts/services';
import { createModuleLogger, getLocale, escapeHTML, randomUUID, t, type NavigationRequest } from '@nestos/common';
import { type IAgentManagementService } from '@nestos/kernel-adapters/contracts';
import {Modal, Toast, type EditorTarget} from '@nestos/ui-common-adapter';

export interface OcrConfigurationControls extends OcrControls {
    documentService(): Promise<OcrService>;
    dispose(): Promise<void>;
    deletionImpact(targets: readonly EditorTarget[]): Promise<string>;
}
export function createOcrControls(load: () => Promise<OcrService>, agents: IAgentManagementService,
    navigate: (request: NavigationRequest) => Promise<void>): OcrConfigurationControls {
    const resource = new OcrAccess(load, agents);
    let pending: Promise<boolean> | undefined;
    let prompt: Promise<void> | undefined;
    const openSettings = async (target: 'models' | 'prompt'): Promise<void> => {
        if (target === 'prompt') return prompt ??= resource.get().then(service => editOcrPrompt(service, agents)).finally(() => { prompt = undefined; });
        await navigate({ target: 'toolbox', resourceId: '/connections' });
    };
    const configure = (): Promise<boolean> => pending ??= resource.get().then(service => showConfiguration(service, openSettings)).finally(() => { pending = undefined; });
    return {
        documentService: () => resource.get(),
        reviewImage: async (image, source, signal) => {
            const {reviewImage} = await import('@nestos/ocr');
            const operationId = randomUUID(), started = performance.now(), logger = createModuleLogger('image-ocr');
            const record = (result: string, code?: string) => logger.info('ocr.review', {
                operationId, operation: 'ocr.review', stage: source, result, code, durationMs: Math.round(performance.now() - started),
            });
            signal.throwIfAborted();
            let requestIndex = 0;
            const parts = await reviewImage({image, source, signal, locale: getLocale(),
                prepare: async active => {
                    const ready = await (await resource.get()).ready(); active.throwIfAborted();
                    return ready || configure();
                },
                recognize: async (blob, mode, active) => {
                    const start = performance.now(), index = ++requestIndex;
                    const result = await (await resource.get()).recognize(blob, active, mode);
                    logger.info('ocr.request', {operationId, operation:'ocr.review', stage:'recognize', result:'success',
                        index, mode, bytes:blob.size, durationMs:Math.round(performance.now()-start)});
                    return result;
                },
                onAnalysis: event => logger.info('ocr.layout', {operationId, operation:'ocr.review', stage:'analysis',
                    result:'success', ...event}),
                onError: code => record('failure', code)});
            record(parts ? 'success' : 'cancelled');
            return parts;
        },
        configure, label: async () => (await resource.get()).label(),
        readSettings: async () => configurationState(await resource.get()),
        saveSettings: async value => { const service = await resource.get(); await service.save({ ...await service.readSettings(), ...value }); },
        openSettings,
        subscribe: listener => resource.subscribe(listener),
        recognize: async (image, signal) => {
            signal?.throwIfAborted(); const service = await resource.get();
            const ready = await service.ready(); signal?.throwIfAborted();
            if (!ready && !await configure()) throw new Error(t('ocr.cancelled'));
            signal?.throwIfAborted(); return service.recognize(image, signal);
        },
        deletionImpact: async targets => deletionImpact(await resource.get(), agents, targets),
        dispose: () => resource.close(),
    };
}
async function deletionImpact(service: OcrService, agents: IAgentManagementService, targets: readonly EditorTarget[]): Promise<string> {
    const [settings, connections] = await Promise.all([service.readSettings(), agents.getConnections()]);
    const affected = targets.some(target => target.kind === 'entity' && (
        (target.entityType === 'system-prompt' && target.id === settings.systemPromptId)
        || (target.entityType === 'connection' && target.id === settings.connectionId)
        || (target.entityType === 'provider' && connections.some(c => c.id === settings.connectionId && c.providerId === target.id))));
    return affected ? t('ocr.deleteImpact') : '';
}
async function showConfiguration(service: OcrService,
    openSettings: OcrControls['openSettings']): Promise<boolean> {
    const {renderOcrSettings, readOcrSettings} = await import('@nestos/llm-ui-adapter/settings');
    const id = 'ocr-' + randomUUID(), body = `<div id="${id}">${renderOcrSettings(await configurationState(service), id)}</div>`;
    return new Promise(resolve => {
        const modal = new Modal(t('ocr.configure'), body, {
            width: '560px', onCancel: () => resolve(false),
            onConfirm: async element => {
                await service.save({ ...await service.readSettings(), ...readOcrSettings(element) }); resolve(true);
            },
        });
        modal.show();
        const form = document.getElementById(id)!;
        const select = form.querySelector<HTMLSelectElement>('[name=ocr-connection]')!;
        select.addEventListener('change', () => {
            const native = !!select.selectedOptions[0]?.hasAttribute('data-native-ocr');
            form.querySelector<HTMLElement>('[data-ocr-open="prompt"]')!.hidden = native;
            form.querySelector<HTMLElement>('[data-native-help]')!.hidden = !native;
        });
        form.addEventListener('click', event => {
            const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-ocr-open]');
            if (!button) return;
            modal.hide(); resolve(false);
            void openSettings(button.dataset.ocrOpen === 'prompt' ? 'prompt' : 'models')
                .catch(error => Toast.error(escapeHTML(String(error))));
        });
    });
}
async function configurationState(service: OcrService): Promise<OcrSettingsState> {
    await service.prepareConfiguration();
    const [settings, entries] = await Promise.all([service.readSettings(), service.connections()]);
    const value = { connectionId: settings.connectionId };
    const connections: OcrSettingsState['connections'] = [{ id: '', label: t('ocr.unconfigured') }, ...entries.map(item => ({
        id: item.connection.id, disabled: !item.available, native: item.native, supported: !!item.native || !!item.modelId,
        label: [item.connection.name, item.native ? 'OCR API' : item.modelId, item.tier && t(`ocr.tier.${item.tier}`), item.reason].filter(Boolean).join(' · '),
    }))];
    if (value.connectionId && !entries.some(item => item.connection.id === value.connectionId))
        connections.push({ id: value.connectionId, label: t('ocr.connectionMissing', { id: value.connectionId }), disabled: true });
    return { value, connections };
}
