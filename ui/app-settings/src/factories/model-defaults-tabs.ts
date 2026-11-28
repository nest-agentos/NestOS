import {createModuleLogger, randomUUID, t} from '@nestos/common';
import './model-defaults-tabs.css';

export type MountSettingsSection = (container: HTMLElement) => Promise<{destroy(): void}>;
export interface ModelDefaultsExtraTab {label: string; mount: MountSettingsSection}
const log = createModuleLogger('model-defaults');

export function modelDefaultsTabs(container: HTMLElement, mount?: MountSettingsSection, extraTabs: ModelDefaultsExtraTab[] = []) {
    const nav = document.createElement('div'), models = document.createElement('div');
    const lifetime = new AbortController(), id = randomUUID();
    models.dataset.modelDefaultsGeneral = '';
    nav.className = 'model-defaults-tabs'; nav.setAttribute('role', 'tablist'); nav.setAttribute('aria-label', t('modelDefaults.title'));
    const descriptors: Array<{label: string; panel: HTMLElement; section?: ReturnType<typeof lazySection>}> = [
        {label: t('modelDefaults.modelsTab'), panel: models},
    ];
    if (mount) {
        const kanban = document.createElement('div');
        descriptors.push({label: t('modelDefaults.kanbanTab'), panel: kanban, section: lazySection(kanban, mount, lifetime.signal)});
    }
    for (const extra of extraTabs) {
        const panel = document.createElement('div');
        descriptors.push({label: extra.label, panel, section: lazySection(panel, extra.mount, lifetime.signal)});
    }
    const tabs = descriptors.map((item, index) => tab(id, item.label, index, item.panel));
    const activate = (index: number) => {
        tabs.forEach((button, i) => {
            button.setAttribute('aria-selected', String(index === i));
            button.tabIndex = index === i ? 0 : -1;
            descriptors[i].panel.hidden = index !== i;
        });
        descriptors[index]?.section?.open();
    };
    tabs.forEach((button, index) => button.addEventListener('click', () => activate(index), {signal: lifetime.signal}));
    nav.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const current = tabs.indexOf(event.target as HTMLButtonElement);
        const last = tabs.length - 1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
            : event.key === 'ArrowRight' ? (current + 1) % tabs.length : (current - 1 + tabs.length) % tabs.length;
        tabs[next].focus();
    }, {signal: lifetime.signal});
    nav.append(...tabs);
    container.replaceChildren(nav, ...descriptors.map(item => item.panel));
    activate(0);
    return {
        models,
        destroy: () => {
            lifetime.abort();
            descriptors.forEach(item => {item.section?.destroy(); item.panel.remove();});
            nav.remove();
        },
    };
}

function tab(scope: string, label: string, index: number, panel: HTMLElement): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = label; button.id = `settings-tab-${scope}-${index}`;
    button.setAttribute('role', 'tab');
    panel.id = `settings-panel-${scope}-${index}`;
    panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', button.id);
    button.setAttribute('aria-controls', panel.id);
    return button;
}

function lazySection(panel: HTMLElement, mount: MountSettingsSection, signal: AbortSignal) {
    let pending = false, section: Awaited<ReturnType<MountSettingsSection>> | undefined;
    async function open() {
        if (pending || section || signal.aborted) return;
        pending = true;
        const status = document.createElement('p'); status.setAttribute('role', 'status');
        status.textContent = t('kanban.boardControl.loading'); panel.replaceChildren(status);
        const operationId = randomUUID(), started = performance.now();
        try {
            const mounted = await mount(panel);
            if (signal.aborted) {mounted.destroy(); return;}
            section = mounted; status.remove();
        } catch (error) {
            if (signal.aborted) return;
            const code = (error as {code?: unknown})?.code;
            const safeCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'KANBAN_SETTINGS_LOAD_FAILED';
            log.warn('settings.tab', {operationId, stage: 'load', result: 'failure', code: safeCode, durationMs: Math.round(performance.now() - started)});
            status.setAttribute('role', 'alert'); status.textContent = t('modelDefaults.harnessTabFailed');
            const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = t('kanban.refresh');
            retry.addEventListener('click', () => {void open();}, {signal}); panel.append(retry);
        } finally {pending = false;}
    }
    return {open: () => {void open();}, destroy: () => section?.destroy()};
}
