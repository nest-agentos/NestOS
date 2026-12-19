import {createModuleLogger} from '../utils/MemoryLogger';
import {randomUUID} from '../utils/random';
// @file: common/i18n/index.ts
// Lightweight i18n — no runtime dependencies, tree-shakeable, domain-split.

import { zhCN } from './zh-CN';
import type { LocaleKey } from './zh-CN';
export type { LocaleKey, LocaleStrings } from './zh-CN';

import {getLocale,setLocaleCode} from './locale';
export {getLocale} from './locale';
export type {Locale} from './locale';
import type {Locale} from './locale';

export type I18nDomain =
    | 'kanban' | 'twin' | 'dream' | 'toolbox'
    | 'superadmin' | 'convert' | 'mail' | 'cells' | 'calendar'
    | 'room' | 'flow';

type StringMap = Record<string, string>;
type DomainLoader = () => Promise<StringMap>;

const DOMAIN_LOADERS: Record<I18nDomain, Record<Locale, DomainLoader>> = {
    kanban: { 'zh-CN': () => import('./domains/kanban.zh-CN').then(m => m.kanbanZhCN), en: () => import('./domains/kanban.en').then(m => m.kanbanEn) },
    twin: { 'zh-CN': () => import('./domains/twin.zh-CN').then(m => m.twinZhCN), en: () => import('./domains/twin.en').then(m => m.twinEn) },
    dream: { 'zh-CN': () => import('./domains/dream.zh-CN').then(m => m.dreamZhCN), en: () => import('./domains/dream.en').then(m => m.dreamEn) },
    toolbox: { 'zh-CN': () => import('./domains/toolbox.zh-CN').then(m => m.toolboxZhCN), en: () => import('./domains/toolbox.en').then(m => m.toolboxEn) },
    superadmin: { 'zh-CN': () => import('./domains/superadmin.zh-CN').then(m => m.superadminZhCN), en: () => import('./domains/superadmin.en').then(m => m.superadminEn) },
    convert: { 'zh-CN': () => import('./domains/convert.zh-CN').then(m => m.convertZhCN), en: () => import('./domains/convert.en').then(m => m.convertEn) },
    mail: { 'zh-CN': () => import('./domains/mail.zh-CN').then(m => m.mailZhCN), en: () => import('./domains/mail.en').then(m => m.mailEn) },
    cells: { 'zh-CN': () => import('./domains/cells.zh-CN').then(m => m.cellsZhCN), en: () => import('./domains/cells.en').then(m => m.cellsEn) },
    calendar: { 'zh-CN': () => import('./domains/calendar.zh-CN').then(m => m.calendarZhCN), en: () => import('./domains/calendar.en').then(m => m.calendarEn) },
    room: { 'zh-CN': () => import('./domains/room.zh-CN').then(m => m.roomZhCN), en: () => import('./domains/room.en').then(m => m.roomEn) },
    flow: { 'zh-CN': () => import('./domains/flow.zh-CN').then(m => m.flowZhCN), en: () => import('./domains/flow.en').then(m => m.flowEn) },
};

const PREFIX_DOMAIN: Partial<Record<string, I18nDomain>> = {
    kanban: 'kanban', twin: 'twin', dream: 'dream', toolbox: 'toolbox',
    superadmin: 'superadmin', convert: 'convert', mail: 'mail',
    cells: 'cells', cellsManagement: 'cells', calendar: 'calendar',
    room: 'room', flow: 'flow',
};

const LOCALES: Partial<Record<Locale, StringMap>> = { 'zh-CN': { ...zhCN } };
const loadedDomains = new Set<string>();
const activatedDomains = new Set<I18nDomain>();
const inflightDomains = new Map<string, Promise<void>>();
let changing = 0;
const log = createModuleLogger('i18n');

function domainKey(locale: Locale, domain: I18nDomain): string {
    return `${locale}:${domain}`;
}

async function loadDomainPack(locale: Locale, domain: I18nDomain): Promise<void> {
    const key = domainKey(locale, domain);
    if (loadedDomains.has(key)) return;
    const pending = inflightDomains.get(key);
    if (pending) return pending;
    const started = Date.now(), operationId = randomUUID();
    const task = DOMAIN_LOADERS[domain][locale]().then(pack => {
        LOCALES[locale] = { ...(LOCALES[locale] ?? {}), ...pack };
        loadedDomains.add(key);
        log.info('locale.domain.load', { operationId, domain, locale, stage: 'pack', result: 'success', durationMs: Date.now() - started });
    }).catch(() => {
        log.warn('locale.domain.load', { operationId, domain, locale, stage: 'pack', result: 'failure', code: 'LOCALE_DOMAIN_LOAD_FAILED', durationMs: Date.now() - started });
        throw Object.assign(new Error('LOCALE_DOMAIN_LOAD_FAILED'), { code: 'LOCALE_DOMAIN_LOAD_FAILED' });
    }).finally(() => {
        inflightDomains.delete(key);
    });
    inflightDomains.set(key, task);
    return task;
}

/** Load a module's translation pack on demand for the active locale. */
export async function ensureLocaleDomain(domain: I18nDomain, locale: Locale = getLocale()): Promise<void> {
    activatedDomains.add(domain);
    await loadDomainPack(locale, domain);
    if (locale !== 'zh-CN') await loadDomainPack('zh-CN', domain).catch(() => {});
}

/** Switching language loads its core catalog and active domain packs first; a newer selection supersedes an older load. */
export async function setLocale(locale: Locale): Promise<void> {
    if (!['zh-CN', 'en'].includes(locale)) throw Object.assign(new Error('LOCALE_UNSUPPORTED'), { code: 'LOCALE_UNSUPPORTED' });
    const generation = ++changing;
    const domains = [...activatedDomains];
    await loadLocale(locale);
    if (domains.length) await Promise.all(domains.map(domain => loadDomainPack(locale, domain)));
    if (generation === changing) setLocaleCode(locale);
}

async function loadLocale(locale: Locale): Promise<StringMap> {
    if (LOCALES[locale]) return LOCALES[locale]!;
    const started = Date.now(), operationId = randomUUID();
    try {
        const core = locale === 'en' ? (await import('./en')).en : zhCN;
        LOCALES[locale] = { ...(LOCALES[locale] ?? {}), ...core };
        log.info('locale.load', { operationId, stage: 'catalog', result: 'success', durationMs: Date.now() - started });
        return LOCALES[locale]!;
    } catch {
        log.warn('locale.load', { operationId, stage: 'catalog', result: 'failure', code: 'LOCALE_MODULE_LOAD_FAILED', durationMs: Date.now() - started });
        throw Object.assign(new Error('LOCALE_MODULE_LOAD_FAILED'), { code: 'LOCALE_MODULE_LOAD_FAILED' });
    }
}

/** Legacy label inspection is explicit and does not add inactive catalogs to startup. */
export async function translatedValues(key: LocaleKey): Promise<readonly string[]> {
    const domain = PREFIX_DOMAIN[key.split('.')[0] ?? ''];
    const catalogs = await Promise.all([
        loadLocale('zh-CN').then(async base => { if (domain) await loadDomainPack('zh-CN', domain); return LOCALES['zh-CN'] ?? base; }),
        loadLocale('en').then(async base => { if (domain) await loadDomainPack('en', domain); return LOCALES['en'] ?? base; }),
    ]);
    return [...new Set(catalogs.map(strings => strings[key] ?? key))];
}

/**
 * Translate a key to the current locale's string.
 *
 * Fallback chain: current locale → zh-CN → key itself.
 */
export function t(key: LocaleKey, params?: Record<string, string | number>): string {
    const strings = LOCALES[getLocale()] ?? LOCALES['zh-CN'];
    let str: string = strings?.[key]
        ?? LOCALES['zh-CN']?.[key]
        ?? key;

    if (params) {
        for (const [k, v] of Object.entries(params)) {
            str = str.replaceAll(`{${k}}`, String(v));
        }
    }

    return str;
}

// Re-export everything from sub-modules for a single import point
export * from './icons';
export * from './zh-CN';
