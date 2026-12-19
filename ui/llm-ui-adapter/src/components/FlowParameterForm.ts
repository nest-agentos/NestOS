import '../styles/flow';
import {voiceOptions} from '@nestos/ui-common-adapter';
import {syncConnectionParameters} from './FlowConnectionParameters';
import {groupFlowParameterFields} from './FlowParameterPresentation';
import { escapeHTML, t } from '@nestos/common';
import { type FlowInputGroup, type FlowParameter, type JsonValue, validFlowImages, validFlowFiles, validateFlowInputGroups } from '@nestos/llm-flow/contracts';
import { type ConnectionMeta } from '@nestos/driver-llm/contracts';
import { bindParameterInputs, renderParameterFields, readParameterFields, type ParameterFormOptions } from '@nestos/llm-ui/forms';
import { bindFlowImageFields, imageParameterField, type FlowInitialFiles } from './FlowImageFields';
import {bindFlowFileFields, fileParameterField} from './FlowFileFields';
import {bindFlowParameterState, readSelectedFlowParameters, renderFlowInputGroups, showFlowFieldError} from './FlowParameterState';
import {collectFlowConnections, flowConnectionFields, updateFlowConnectionRequirements, validateFlowConnectionForm} from './FlowConnectionFields';

export {bindFlowParameterState, showFlowFieldError, validateFlowConnectionForm};

export interface FlowConnectionSelection {
    assets?: import('./FlowImageFields').FlowImageAssetPort;
    connections: Array<ConnectionMeta & { voices?: string[]; operationModels?: Partial<Record<import('@nestos/kernel-adapters/contracts').ModelOperation, string>> }>;
    slots?: import('@nestos/llm-flow/contracts').FlowConnection[];
    bindings?: Record<string, string>;
    selected?: string;
    onChange(id: string | undefined): void;
    validate?(values?: Record<string, JsonValue>): Promise<void>;
}
export interface FlowParameterExtension {
    initialFiles?: FlowInitialFiles;
    inputGroups?: readonly FlowInputGroup[];
    mount?(dialog: HTMLElement): () => void;
    validate?(): void;
    submitLabel?: Parameters<typeof t>[0];
    formatError?(error: unknown): string;
    withSubmissionSignal?: boolean;
}

/** Validate before closing so invalid input can be corrected repeatedly. */
export function promptFlowParameters(parameters: FlowParameter[], title?: string, submit?: (values: Record<string, JsonValue>, signal?: AbortSignal) => Promise<void>, signal?: AbortSignal, connection?: FlowConnectionSelection, assets = connection?.assets, description?: string, extension?: FlowParameterExtension): Promise<Record<string, JsonValue> | null> {
    return new Promise(resolve => {
        const lifetime = new AbortController();
        const {dialog, imagesReady, unmount} = mountParameterDialog(parameters, title, Boolean(submit), connection, assets, description, extension);
        const isCurrent = () => !lifetime.signal.aborted && !signal?.aborted;
        const collect = () => {
            if (!isCurrent()) throw new Error(t('flow.launch.cancel'));
            extension?.validate?.();
            const values = readFlowParameterForm(dialog, parameters, connection);
            return connection?.validate ? validateFlowConnectionForm(dialog, connection, values).then(() => values) : values;
        };
        const read = () => { const pending = imagesReady(); return pending ? pending.then(collect) : collect(); };
        const result = bindParameterSubmission(dialog, read, submit, lifetime.signal, isCurrent, extension);
        dialog.querySelector('[data-cancel]')!.addEventListener('click', () => dialog.close());
        const abort = () => dialog.close(); signal?.addEventListener('abort', abort, {once: true});
        dialog.addEventListener('close', () => {
            const values = signal?.aborted ? null : result();
            lifetime.abort(); signal?.removeEventListener('abort', abort); unmount(); dialog.remove(); resolve(values);
        }, {once: true});
        document.body.append(dialog); dialog.showModal(); if (signal?.aborted) abort();
    });
}

function mountParameterDialog(parameters: FlowParameter[], title: string | undefined, submitting: boolean,
    connection?: FlowConnectionSelection, assets?: FlowConnectionSelection['assets'], description?: string, extension?: FlowParameterExtension) {
    const dialog = document.createElement('dialog'); dialog.className = 'dag-dialog flow-parameter-dialog';
    dialog.setAttribute('aria-labelledby', 'flow-parameter-dialog-title');
    dialog.innerHTML = parameterDialogTemplate(parameters, title, submitting, connection, description, extension?.inputGroups);
    const binding = bindFlowRunState(dialog, parameters, extension?.inputGroups ?? [], connection);
    const initialName = Object.keys(extension?.initialFiles ?? {}).find(name => extension?.initialFiles?.[name]?.length);
    if (initialName && !parameters.some(field => field.inputSource === 'composer.text' && field.default))
        [...dialog.querySelectorAll<HTMLButtonElement>('[data-flow-tab]')].find(tab => tab.dataset.flowTab === initialName)?.click();
    const images = bindFlowImageFields(dialog, parameters, assets, extension?.initialFiles);
    const files = bindFlowFileFields(dialog, parameters, assets, extension?.initialFiles), unmount = extension?.mount?.(dialog);
    const imagesReady = () => {
        const pending = [images(), files()].filter((task): task is Promise<void> => task !== undefined);
        return pending.length ? Promise.all(pending).then(() => {}) : undefined;
    };
    if (extension?.submitLabel) dialog.querySelector('button[type="submit"]')!.textContent = t(extension.submitLabel);
    return {dialog, imagesReady, unmount: () => {unmount?.(); binding.destroy();}};
}

function bindParameterSubmission(dialog: HTMLElement, read: () => Record<string, JsonValue> | Promise<Record<string, JsonValue>>,
    submit: ((values: Record<string, JsonValue>, signal?: AbortSignal) => Promise<void>) | undefined,
    signal: AbortSignal, isCurrent: () => boolean, extension?: FlowParameterExtension): () => Record<string, JsonValue> | null {
    let submitting = false, result: Record<string, JsonValue> | null = null;
    dialog.querySelector('form')!.addEventListener('submit', async event => {
        event.preventDefault(); if (submitting || !isCurrent()) return;
        submitting = true;
        const restore = freezeParameterControls(dialog);
        try {
            const pending = read(), values = pending instanceof Promise ? await pending : pending;
            if (!isCurrent()) return;
            await (extension?.withSubmissionSignal ? submit?.(values, signal) : submit?.(values));
            if (!isCurrent()) return;
            result = values; (dialog as HTMLDialogElement).close();
        } catch (error) {
            if (isCurrent()) {
                restore(); showFlowFieldError(dialog, error);
                dialog.querySelector('[data-form-error]')!.textContent = extension?.formatError?.(error)
                    ?? (error instanceof Error ? error.message : t('flow.launch.invalidValue'));
            }
        } finally { submitting = false; restore(); }
    });
    return () => result;
}

function freezeParameterControls(dialog: HTMLElement): () => void {
    const controls = [...dialog.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>('input, select, textarea, button')]
        .filter(control => !control.hasAttribute('data-cancel')).map(control => ({control, disabled: control.disabled}));
    controls.forEach(({control}) => {control.disabled = true;});
    return () => controls.forEach(({control, disabled}) => {control.disabled = disabled;});
}

export function flowParameterFields(parameters: FlowParameter[], connection?: FlowConnectionSelection, groups: readonly FlowInputGroup[] = []): string {
    const inputs = parameters.length ? compactParameterFields(parameters, groups) : '';
    return groupFlowParameterFields(inputs + (connection ? parameterSection('flow.parameters.connections', flowConnectionFields(connection)) : ''), parameters, connection?.slots);
}

function compactParameterFields(parameters: FlowParameter[], groups: readonly FlowInputGroup[]): string {
    const template = document.createElement('template');
    template.innerHTML = renderParameterFields(parameters, parameterOptions(parameters));
    const inputs: string[] = [], options: string[] = [], advanced: string[] = [];
    for (const row of template.content.children) {
        const field = parameters[Number((row as HTMLElement).dataset.parameterRow)];
        const important = field.required || field.inputSource || groups.some(group => group.parameters.includes(field.name));
        const target = field.role === 'policy' ? advanced : field.role === 'option' ? options
            : field.role === 'input' || important ? inputs : advanced;
        target.push(row.outerHTML);
    }
    return (inputs.length ? parameterSection('flow.parameters.inputs', renderFlowInputGroups(parameters, groups) + inputs.join('')) : '')
        + (options.length ? parameterSection('flow.parameters.options', options.join('')) : '')
        + (advanced.length ? `<details class="flow-parameter-more"><summary>${escapeHTML(t('flow.parameters.advanced'))}</summary>
            <div class="flow-parameter-section__fields">${advanced.join('')}</div></details>` : '');
}

/** Reuse form parsing and constraints without opening a confirmation dialog. */
export function readFlowParameterDefaults(parameters: FlowParameter[], groups: FlowInputGroup[] = []): Record<string, JsonValue> {
    const root = document.createElement('div');
    root.innerHTML = renderParameterFields(parameters, parameterOptions(parameters));
    const values = readParameterFields(root, parameters, parameterOptions(parameters));
    const issues = validateFlowInputGroups(parameters, groups, values);
    if (issues.length) throw new Error(issues[0].message);
    return values;
}

export function readFlowParameterForm(root: HTMLElement, parameters: FlowParameter[], connection?: FlowConnectionSelection): Record<string, JsonValue> {
    const values = readSelectedFlowParameters(root, parameters, (field, parameter) => readParameterFields(field, [parameter], parameterOptions([parameter])));
    if (connection) collectFlowConnections(root, connection, values);
    return values;
}

function parameterDialogTemplate(
    parameters: FlowParameter[], title: string | undefined, submitting: boolean,
    connection?: FlowConnectionSelection, description?: string, groups?: readonly FlowInputGroup[],
): string {
    return `<form novalidate><header class="flow-parameter-dialog__header">
        <h2 id="flow-parameter-dialog-title" tabindex="-1" autofocus>${escapeHTML(title ?? t('flow.launch.title'))}</h2>
        ${description ? `<p>${escapeHTML(description)}</p>` : ''}</header>
        <div class="flow-parameter-dialog__body">${flowParameterFields(parameters, connection, groups)}</div>
        <footer class="flow-parameter-dialog__footer"><p data-form-error class="dag-dialog__error" role="alert"></p>
            <menu><button type="button" data-cancel>${escapeHTML(t('flow.launch.cancel'))}</button>
                <button type="submit">${escapeHTML(t(submitting ? 'flow.editor.submit' : 'flow.launch.confirm'))}</button></menu>
        </footer></form>`;
}

function parameterSection(title: Parameters<typeof t>[0], content: string): string {
    return `<section class="flow-parameter-section"><h3 class="flow-parameter-section__title">${escapeHTML(t(title))}</h3>
        <div class="flow-parameter-section__fields">${content}</div></section>`;
}

function parameterOptions(parameters: FlowParameter[]): ParameterFormOptions {
    return {
        mode: 'run',
        labels: {required: ''},
        error: (kind, parameter) => {
            const name = parameter.label?.trim() || parameter.name;
            if (kind === 'required') return t(['images', 'files', 'select'].includes(parameter.widget ?? '')
                ? 'flow.launch.selectionRequired' : 'flow.launch.required', { name });
            if (kind === 'number') return t('flow.launch.numberRequired');
            if (kind === 'json') return t('flow.launch.jsonRequired');
            if (kind === 'range') return t('flow.launch.numericRange', { name });
            return t('flow.launch.invalidValue');
        },
        renderField: (_parameter, index, defaultRender) => {
            const parameter = parameters[index], content = ['images', 'files'].includes(parameter.widget ?? '') ? renderMaterialParameter(parameter, index) : defaultRender();
            const requirement = `<small class="flow-parameter-section__requirement" data-parameter-requirement>${escapeHTML(t(parameter.required ? 'flow.parameters.required' : 'flow.parameters.optional'))}</small>`;
            return `<div class="flow-parameter-row${parameter.type === 'json' || parameter.type === 'string' && parameter.widget !== 'text' && !parameter.options?.length ? ' flow-parameter-row--wide' : ''}" data-parameter-row="${index}">${content.replace('</span>', requirement + '</span>')}</div>`;
        },
        parseField: (_parameter, index, _field, defaultParse) => {
            const value = defaultParse(), parameter = parameters[index];
            if (parameter.widget === 'images' && !validFlowImages(value, parameter.imageConstraints)) throw new Error(t('flow.launch.imagesInvalid'));
            if (parameter.widget === 'files' && !validFlowFiles(value, parameter.fileConstraints)) throw new Error(t('flow.launch.filesInvalid'));
            return value;
        },
    };
}

function renderMaterialParameter(parameter: FlowParameter, index: number): string {
    const name = escapeHTML(parameter.label?.trim() || parameter.name);
    const description = parameter.description ? `<small class="llm-parameter-field__help">${escapeHTML(parameter.description)}</small>` : '';
    const label = `<span class="llm-parameter-field__label">${name}</span>${description}`;
    const render = parameter.widget === 'files' ? fileParameterField : imageParameterField;
    return render(parameter, index, label, `data-parameter="${index}" name="${escapeHTML(parameter.name)}"`);
}

/** Share connection-derived state across modal and embedded launch forms. */
export function bindFlowRunState(root: HTMLElement, parameters: FlowParameter[], groups: readonly FlowInputGroup[], connection?: FlowConnectionSelection) {
    const events = new AbortController();
    const inputs = bindParameterInputs(root, parameters, voiceOptions(), field =>
        field.role !== 'policy' && field.role !== 'option' && field.inputSource !== 'composer.attachments'
        && !field.presentation?.connectionVoices && !field.presentation?.connectionToggle);
    const sync = () => syncConnectionParameters(root, parameters, connection);
    syncConnectionParameters(root, parameters, connection, true);
    root.addEventListener('input', sync, {capture: true, signal: events.signal});
    root.addEventListener('change', sync, {capture: true, signal: events.signal});
    const unbind = bindFlowParameterState(root, parameters, groups, values => {
        if (connection) updateFlowConnectionRequirements(root, connection, values);
        sync();
        inputs.resetHidden();
    });
    root.addEventListener('toggle', () => inputs.resetHidden(), {capture: true, signal: events.signal});
    return {reset: inputs.reset, destroy() {events.abort(); inputs.destroy(); unbind();}};
}
