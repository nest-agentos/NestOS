import {formatDateTime} from '@nestos/ui-common';
import {viewPagination} from './scan-list';
import type {CollectionProject} from './collection-destination';
import {t} from '@nestos/common';
import {sessionRoute} from '@nestos/app-contracts';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {scannerHistory, scanCollectionSummary, scanRunState} from './scan-history';
import {collectionFields} from './collection-fields';
import {collectionDestinationSummary} from './collection-destination';
import type {TwinScannerTool} from '@nestos/app-contracts';
import {executorFields} from './scanner-fields';
import type {ScannerTarget} from './host';
import { twinError } from './error-view';
import { escapeHTML, escapeAttr } from '@nestos/common';
import { TWIN_KINDS } from '@nestos/app-contracts';
import type { TwinScanPlan, TwinScanRun, TwinDataRecord } from '@nestos/app-contracts/services';
import { button, label, select, sources, updateSettings, type TwinSnapshot } from './view';
import { scanListFilters, scanListPagination } from './scan-list';

export {scanRunState} from './scan-history';

export type TwinSourcesTab = 'sources' | 'plans' | 'runs';
type ScanTab = {id: TwinSourcesTab; title: string; count?: number; body: string};

export function scanPage(snapshot: TwinSnapshot, connections: Array<{ id: string; name: string }>, tab: TwinSourcesTab, targets: ScannerTarget[] = [], tools: TwinScannerTool[] = [], projects: CollectionProject[] = []): string {
    const configured = connections.some(connection => connection.id === snapshot.settings.data.connectionId);
    return scanSummary(snapshot)
        + `<details class="twin__panel" data-scan-settings data-configured="${configured}"${configured ? '' : ' open'}><summary>${escapeHTML(label('updateSettings'))}</summary>${updateSettings(snapshot, connections)}</details>`
        + scanTabs('twin-scan', label('sources'), tab, [
            {id: 'plans', title: label('scanPlans'), count: snapshot.scans.plans.length, body: plans(snapshot, targets, tools, projects)},
            {id: 'sources', title: label('scanTargets'), count: snapshot.pagination?.sources.all ?? snapshot.pagination?.sources.total ?? snapshot.sources.length,
                body: `<h3>${escapeHTML(label('scanTargets'))}</h3><p class="twin__help">${escapeHTML(label('scanTargetsHelp'))}</p>${sources(snapshot, connections)}`},
            {id: 'runs', title: label('scanRuns'), count: snapshot.pagination?.runs.total ?? snapshot.scans.runs.length, body: scanRunPage(snapshot)},
        ]);
}

export function scheduledTasksPage(snapshot: TwinSnapshot, tab: TwinSourcesTab, targets: ScannerTarget[], tools: TwinScannerTool[], projects: CollectionProject[]): string {
    return scanTabs('toolbox-schedule', t('toolbox.scheduledTasks'), tab, [
        {id: 'plans', title: t('toolbox.scheduledTaskList'), body: plans(snapshot, targets, tools, projects, true)},
        {id: 'runs', title: label('scanRuns'), body: scanRunPage(snapshot)},
    ]);
}

function scanTabs(prefix: string, title: string, active: TwinSourcesTab, tabs: ScanTab[]): string {
    const buttons = tabs.map(({id, title, count}) => `<button type="button" role="tab" id="${prefix}-tab-${id}" data-action="scanTab" data-id="${id}" aria-controls="${prefix}-panel-${id}" aria-selected="${active === id}" tabindex="${active === id ? 0 : -1}">${escapeHTML(title)}${count === undefined ? '' : `<span class="twin__count">${count}</span>`}</button>`).join('');
    return `<nav class="twin__scan-tabs" role="tablist" aria-label="${escapeAttr(title)}">${buttons}</nav>`
        + tabs.map(({id, body}) => `<section class="twin__scan-panel" id="${prefix}-panel-${id}" data-scan-panel="${id}" role="tabpanel" aria-labelledby="${prefix}-tab-${id}"${active !== id ? ' hidden' : ''}>${body}</section>`).join('');
}

function scanSummary(snapshot: TwinSnapshot): string {
    const metrics = [['updateRules', snapshot.scans.plans.filter(plan => plan.data.enabled).length],
        [snapshot.pagination ? 'scanTargets' : 'connectedSources', snapshot.pagination?.sources.all ?? snapshot.pagination?.sources.total ?? snapshot.sources.filter(source => source.data.enabled).length],
        ['activeKnowledge', snapshot.memories.filter(memory => memory.supported && memory.data.state === 'active').length]] as const;
    return `<header class="twin__intro"><p class="twin__help">${escapeHTML(label('updatesSubtitle'))}</p>
        <span class="twin__badge">${escapeHTML(label(snapshot.settings.data.paused ? 'updatesPaused' : 'updatesEnabled'))}</span></header>
        <div class="twin__metrics">${metrics.map(([key, value]) => `<div class="twin__metric"><strong>${value}</strong><span>${escapeHTML(label(key))}</span></div>`).join('')}</div>`;
}

function plans(snapshot: TwinSnapshot, targets: ScannerTarget[], tools: TwinScannerTool[], projects: CollectionProject[], scheduled = false): string {
    const intro = scheduled ? '' : `<header class="twin__section-header"><div><h3>${escapeHTML(label('updateRules'))}</h3><p>${escapeHTML(label('scanRulesHelp'))}</p></div></header>
        <p class="twin__help">${escapeHTML(label('updateAvailability'))}</p>`;
    const empty = scheduled ? `<p>${escapeHTML(t('toolbox.scheduledTasksEmpty'))}</p>` : `<div class="twin__empty"><strong>${escapeHTML(label('rulesEmpty'))}</strong><p>${escapeHTML(label('rulesEmptyHelp'))}</p></div>`;
    return `<section class="twin__rules" data-scan-list="plans">${intro}
        <details class="twin__panel"><summary>${escapeHTML(scheduled ? t('toolbox.addScheduledTask') : label('addScanPlan'))}</summary>${scheduled ? '' : `<p class="twin__help">${escapeHTML(label('scanPlanHelp'))}</p>`}${planForm(undefined, targets, tools, projects, scheduled ? 'interval' : 'manual')}</details>
        ${scanListFilters('plans')}
        ${snapshot.scans.plans.length ? snapshot.scans.plans.map(plan => planCard(snapshot, plan, targets, tools, projects)).join('') : empty}${scanListPagination()}</section>`;
}
function planCard(snapshot: TwinSnapshot, plan: TwinDataRecord<TwinScanPlan>, targets: ScannerTarget[], tools: TwinScannerTool[], projects: CollectionProject[]): string {
    const latest = snapshot.scans.runs.filter(run => run.data.planId === plan.id).sort((a, b) => b.data.createdAt - a.data.createdAt)[0];
    const next = snapshot.scans.schedules.find(schedule => schedule.planId === plan.id)?.nextAt ?? 0;
    const query = [plan.data.name, plan.data.focus, ...(plan.data.rules?.include ?? []), ...(plan.data.rules?.exclude ?? []), ...plan.data.kinds].join(' ').toLocaleLowerCase();
    return `<article class="twin__card" data-scan-row="${escapeAttr(plan.id)}" data-scan-text="${escapeAttr(query)}" data-scan-enabled="${plan.data.enabled}"><header class="twin__section-header"><h3>${escapeHTML(plan.data.name)}</h3>
        <span class="twin__badge">${escapeHTML(label(plan.data.enabled ? 'ruleEnabled' : 'disabled'))} · ${escapeHTML(label('scannerTrigger.' + plan.data.trigger))}${['interval', 'changes'].includes(plan.data.trigger) ? ' · ' + plan.data.intervalMinutes + ' ' + escapeHTML(label('minutes')) : ''}${plan.data.anchorMinuteUtc === undefined ? '' : ' · '+anchorTime(plan.data.anchorMinuteUtc)+' UTC'}</span></header>
        ${!plan.data.executor ? `<p>${escapeHTML(plan.data.focus || label('allTopics'))}</p>` : ''}
        ${plan.data.executor ? `<p>${escapeHTML(plan.data.executor.target.kind)} · ${escapeHTML(plan.data.executor.target.id)} · ${escapeHTML(plan.data.executor.target.version)}</p>` : ''}
        <p>${escapeHTML(label('operation.' + (plan.data.mode === 'collect' ? 'collect' : 'analyze')))}</p>
        ${collectionDestinationSummary(plan.data.collection)}
        ${scannerHistory(plan.id, snapshot.scans.runs)}
        <p>${escapeHTML(label('scanNextAt'))}: ${date(next, plan.data.enabled && !['manual', 'event'].includes(plan.data.trigger))}</p>
        ${plan.data.runTokenLimit !== undefined ? `<p>${escapeHTML(label('scannerRunLimit'))}: ${plan.data.runTokenLimit}</p>` : ''}
        ${latest && plan.data.mode !== 'collect' ? `<p>${escapeHTML(label('updatedSources'))}: ${(latest.data.completedSourceCount ?? latest.data.completedSourceIds.length)}${snapshot.pagination ? '' : ' · ' + escapeHTML(label('newMemories')) + ': ' + snapshot.jobs.filter(job => job.data.scanScope?.runId === latest.id).reduce((sum, job) => sum + (job.data.addedMemories ?? 0), 0)}</p>` : ''}
        ${plan.data.enabled ? button('runScanPlan', 'scanNow', plan.id) + button('pauseScanPlan', 'pauseScanPlan', plan.id) : button('enableScanPlan', 'enableScanPlan', plan.id)}
        <button type="button" data-action="addShortcut" data-id="${escapeAttr(plan.id)}">${escapeHTML(t('assistant.addToShortcuts'))}</button>
        ${button('removeScanPlan', 'removeScanPlan', plan.id)}<details><summary>${escapeHTML(label('editScanPlan'))}</summary>${planForm(plan.data, targets, tools, projects, 'manual', plan.id)}</details></article>`;
}

function planForm(data: TwinScanPlan | undefined, targets: ScannerTarget[], tools: TwinScannerTool[], projects: CollectionProject[], trigger: 'manual' | 'interval', id = ''): string {
    return `<form class="twin__form" data-form="scanPlan" data-id="${escapeAttr(id)}">
        ${input('name', 'scanName', data?.name ?? '')}${triggerFields(data, trigger)}${materialFields(data, targets, tools, projects)}${knowledgeFields(data, targets)}${scheduleFields(data)}
        <button type="submit">${escapeHTML(label('save'))}</button>
        <button type="submit" data-run-scanner>${escapeHTML(label('saveAndRunScanner'))}</button></form>`;
}
function materialFields(data: TwinScanPlan | undefined, targets: ScannerTarget[], tools: TwinScannerTool[], projects: CollectionProject[] = []): string {
    return `<fieldset class="twin__step"><legend>${escapeHTML(label('scannerStepSource'))}</legend>
        ${collectionFields(targets, tools, data?.collection, projects)}
        ${select('mode', [{id: 'analyze', name: label('operation.analyze')}, {id: 'collect', name: label('operation.collect')}], data?.mode ?? 'analyze')}
        <div data-source-scope>
        ${select('inputMode', [...(data && !data.rules ? [{id: 'existing', name: label('scannerKeepInput')}] : []),
            {id: 'rules', name: label('scannerRange')}, {id: 'text', name: label('scannerText')}, {id: 'file', name: label('scannerFile')}, {id: 'upload', name: label('scannerUpload')}], data && !data.rules ? 'existing' : 'rules')}
        <label data-input-mode="text" hidden>${escapeHTML(label('scannerText'))}<textarea name="inputText" rows="6"></textarea></label>
        <label data-input-mode="file" hidden>${escapeHTML(label('scannerFile'))}<input name="inputFilePath" placeholder="/home/admin/notes/example.md"></label>
        <label data-input-mode="upload" hidden>${escapeHTML(label('scannerUpload'))}<input name="inputUpload" type="file" accept=".txt,.md,.json,.csv,.yaml,.yml"></label>
        <div data-input-mode="rules">${ruleText('include', 'scanInclude', data?.rules?.include ?? [])}</div>
        <div data-input-mode="rules">${ruleText('exclude', 'scanExclude', data?.rules?.exclude ?? [])}</div>
        <p data-input-mode="rules">${escapeHTML(label('scanRuleSyntax'))}</p><p class="twin__help">${escapeHTML(label('previewScopeHelp'))}</p>
        <span data-input-mode="rules">${button('previewRule', 'previewRule')}</span><pre class="twin__preview" data-preview></pre></div></fieldset>`;
}
function knowledgeFields(data: TwinScanPlan | undefined, targets: ScannerTarget[]): string {
    return `<fieldset class="twin__step" data-knowledge-settings><legend>${escapeHTML(label('scannerStepKnowledge'))}</legend>
        ${executorFields(targets, data?.executor)}${check('autoConfirm', 'on', label('scannerAutoConfirm'), data?.autoConfirm ?? false)}<p class="twin__help">${escapeHTML(label('scannerEvidenceHelp'))}</p>
        <label data-scanner-builtin${data?.executor ? ' hidden' : ''}>${escapeHTML(label('scanFocus'))}<textarea name="focus" maxlength="2000" placeholder="${escapeAttr(label('scanFocusPlaceholder'))}">${escapeHTML(data?.focus ?? '')}</textarea></label>
        <details><summary>${escapeHTML(label('advanced'))}</summary><fieldset class="twin__selection"><legend>${escapeHTML(label('scanKinds'))}</legend>${TWIN_KINDS.map(kind => check('kinds', kind, label(`kind.${kind}`), data?.kinds.includes(kind) ?? true)).join('')}</fieldset></details></fieldset>`;
}
function triggerFields(data: TwinScanPlan | undefined, trigger: 'manual' | 'interval'): string {
    return `<fieldset class="twin__step"><legend>${escapeHTML(label('scannerStepTrigger'))}</legend>
        ${select('trigger', ['manual', 'interval', 'changes', 'event'].map(id => ({id, name: label('scannerTrigger.' + id)})), data?.trigger ?? trigger)}
        <p class="twin__help">${escapeHTML(label('scannerTriggerHelp'))}</p>
        <div data-scanner-interval>${input('intervalMinutes', 'scanInterval', String(data?.intervalMinutes ?? 30), 'number')}
        <label>${escapeHTML(label('scanAnchor'))}<input name="anchorUtc" type="time" value="${anchorTime(data?.anchorMinuteUtc)}"></label></div>
        ${check('enabled', 'on', label('enabled'), data?.enabled ?? true)}</fieldset>`;
}
function scheduleFields(data?: TwinScanPlan): string {
    return `<details data-scanner-budget><summary>${escapeHTML(label('scannerStepSchedule'))}</summary>
        <label>${escapeHTML(label('scannerRunLimit'))}<input name="runTokenLimit" type="number" min="0" max="10000000" step="1" value="${data?.runTokenLimit ?? ''}"></label>
        <p>${escapeHTML(label('scannerRunLimitHelp'))}</p>
        <details><summary>${escapeHTML(label('advanced'))}</summary>
        <label>${escapeHTML(label('maxOutputTokens'))}<input name="maxOutputTokens" type="number" min="128" max="8192" step="1" value="${data?.maxOutputTokens ?? ''}" placeholder="8192"></label>
        <p class="twin__help">${escapeHTML(label('maxOutputTokensHelp'))}</p></details>
        </details>`;
}
const ruleText = (name: string, title: string, lines: string[]) => `<label>${escapeHTML(label(title))}<textarea name="${name}" rows="4" placeholder="${name === 'include' ? 'project:Alpha' : '**/*.log&#10;drafts/'}">${escapeHTML(lines.join('\n'))}</textarea></label>`;

export function scanRunPage(snapshot: TwinSnapshot, selected?: string): string {
    const rows = snapshot.pagination ? [...snapshot.scans.runs] : snapshot.scans.runs.slice(-50).reverse(), pinned = snapshot.scans.runs.find(run => run.id === selected);
    if (pinned && !rows.includes(pinned)) rows.unshift(pinned);
    const worker = snapshot.scans.worker;
    return `<p class="twin__error">${escapeHTML(snapshot.scans.discovery.errors.join(', '))}</p><p>${escapeHTML(label('scanHost'))}: ${escapeHTML(worker.host)} · ${escapeHTML(label(worker.online ? 'scanOnline' : 'scanOffline'))} · ${escapeHTML(worker.error)}</p>
        <p>${escapeHTML(label('scanLeaseHost'))}: ${escapeHTML(worker.ownerHost || label('scanIdle'))}</p>
        <p>${escapeHTML(label('scanHostHelp'))}</p>${rows.map(run => `<article class="twin__card" data-scan-run="${escapeAttr(run.id)}"><h3>${escapeHTML(run.data.name)}</h3>
        <p>${escapeHTML(scanRunState(run.data))}${run.data.mode === 'collect' ? '' : ' · ' + (run.data.completedSourceCount ?? run.data.completedSourceIds.length) + ' / ' + (run.data.sourceCount ?? run.data.sourceIds.length)} · ${escapeHTML(twinError(run.data.error, run.data.errorDetail))}</p>
        ${collectionDestinationSummary(run.data.collection)}
        ${scanCollectionSummary(run.data)}
        ${run.data.mode === 'collect' ? `<p>${escapeHTML(label('scanNoModel'))}</p>` : `<p>${escapeHTML(label('spentTokens'))}: ${run.data.spentTokens} · ${escapeHTML(label('reservedTokens'))}: ${run.data.reservedTokens} · ${escapeHTML(label('tokenLimit'))}: ${run.data.budgetUnlimited ? escapeHTML(label('unlimited')) : run.data.tokenLimit}</p>`}
        ${run.data.runTokenLimit !== undefined ? `<p>${escapeHTML(label('scannerRunLimit'))}: ${run.data.runTokenLimit}</p>` : ''}
        ${button('openScanResults', 'scannerResults', run.id)}
        ${collectionSessionLink(run.data, run.id, selected)}
        <p>${escapeHTML(label('scannerTrigger.' + run.data.trigger))} · ${date(run.data.createdAt)} · ${escapeHTML(label('scanFinishedAt'))}: ${date(run.data.finishedAt)}</p>
        ${['queued', 'running'].includes(run.data.state) ? button('cancelScanRun', 'cancel', run.id) : run.data.planId && snapshot.scans.plans.some(plan => plan.id === run.data.planId && plan.data.enabled) ? button('runScanPlan', 'scanContinue', run.data.planId) : ''}
        <details${selected ? ' open' : ''}><summary>${escapeHTML(label('scanTaskRefs'))}</summary>${snapshot.jobs.filter(job => job.data.scanScope?.runId === run.id).map(job =>
        `<p>${escapeHTML(job.data.sessionId)} / ${escapeHTML(job.data.taskId)} · ${escapeHTML(label(`job.${job.data.state}`))} · ${job.data.offset}–${job.data.end}</p>`).join('') || escapeHTML(label('scanNoModel'))}${snapshot.pagination?.jobs ? viewPagination(snapshot.pagination.jobs) : ''}</details></article>`).join('')}${snapshot.pagination && !selected ? viewPagination(snapshot.pagination.runs) : ''}`;
}
function collectionSessionLink(run: TwinScanRun, id: string, selected?: string): string {
    if (!run.collection) return '';
    if (!selected) return button('openScanRun', 'scannerRunDetails', id);
    if (!run.collectionSessionId) return '';
    const href = workbenchHash(sessionRoute('/' + run.collectionSessionId, 'main'));
    return `<a href="${escapeAttr(href)}">${escapeHTML(label('collectionSession'))}</a>`;
}
const date = (value: number, enabled = true) => value && enabled ? escapeHTML(formatDateTime(new Date(value))) : escapeHTML(label('scanNotScheduled'));
function anchorTime(minutes?: number) {
    return minutes === undefined ? '' : new Date(minutes * 60000).toISOString().slice(11, 16);
}

const input = (name: string, title: string, value: string, type = 'text') => `<label>${escapeHTML(label(title))}<input name="${name}" type="${type}" value="${escapeAttr(value)}" required${type === 'number' ? ' min="1" max="10080" step="1"' : ' maxlength="200"'}></label>`;
const check = (name: string, value: string, title: string, checked: boolean) => `<label><input type="checkbox" name="${name}" value="${escapeAttr(value)}"${checked ? ' checked' : ''}>${escapeHTML(title)}</label>`;
