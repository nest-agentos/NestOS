import { ACTION_ICONS, FILE_ICONS, FILE_BROWSER_ICONS, fileTypeIcon, t } from '@nestos/common';
import { decorateButton } from '@nestos/ui-common';
import { decorateResourceButton, TabBarViewport } from '@nestos/workbench-ui';
import type { IEditor } from '@nestos/ui-common-adapter';
import { createWindowIdResolver, type WindowCloseBatch, type WorkbenchSnapshot } from '@nestos/workbench';
import {navigateWorkspaceBack} from '../navigation/page-history';
import {revealWorkspaceNavigation} from '../navigation/window-navigation';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {windowNavigation} from './window-navigation';
import {openedButton} from './opened-button';
import {compactNavigation} from './compact-navigation';
import {mountContentTitleBar} from './content-titlebar';
import type {ContentTitleBarParts} from '@nestos/ui-common-adapter';
import {contentTitleBar, createWindowTab, MOBILE_NAVIGATION_QUERY, navigationButton, type WindowTabAction} from '@nestos/ui-common-adapter';
import { Drawer, formatDisplayLabel } from '@nestos/vfs-ui';
import type {WindowManagementOptions} from '@nestos/vfs-ui';
import {WindowDescriptions, type WindowDescription} from './window-descriptions';
import {WindowElements, WindowPages, reconcileWindows} from './window-elements';
import { WorkbenchWindows, type WorkbenchWindowBinding, type WorkbenchWindow } from './windows';
import type { PinnedWindow, WindowTimes } from '@nestos/app-contracts/services';
import {captureEditor, restoreEditor, type EditorRecoveryState} from './recovery';
import {bindOpenedKeyboardNavigation, captureFocus, restoreFocus, showTabContextMenu} from './tab-interactions';

import {appendWindowTimes, compareWindows, readWindowTimes, windowTimeFields} from './window-times';

const navigationLog = createModuleLogger('window-navigation');
const retentionLimits = {file: 4, conversation: 5} as const;
type RetentionGroup = keyof typeof retentionLimits;

interface TabsRecovery {
    tabs: NonNullable<WorkbenchSnapshot['tabs']>;
    editors: Map<string, EditorRecoveryState>;
}

export interface WorkbenchTab<T> extends WindowTimes {
    conversationId?: string;
    projectId?: string;
    defaultLabel?: string;
    context?: string;
    navigationLabel?: HTMLElement;
    location?: string;
    statusIcon?: string; statusTooltip?: string;
    icon?: string;
    id: string; title: string; pinned: boolean; preview: boolean;
    dirty: boolean; failed: boolean; panel: HTMLElement; value?: T;
    subscriptions: (() => void)[];
}
interface TabActions<T> {
    toggleSidebar?(): void;
    navigation?: string;
    defaultWindow?: {id: string; title: string; placeholder?: boolean};
    retention?(tab: WorkbenchTab<T>): RetentionGroup | undefined;
    canEvict?(tab: WorkbenchTab<T>): boolean;
    parent?(tab: WorkbenchTab<T>): Promise<void>;
    canGoUp?(tab: WorkbenchTab<T>): boolean;
    describe?(tab: WorkbenchTab<T>): Promise<{ context?: string; location?: string }>;
    activate(id: string): Promise<void>;
    dispose(tab: WorkbenchTab<T>): Promise<void>;
    empty(): void;
    showEmpty?(): Promise<void>;
    error(error: unknown): void;
    changed?(): void;
}

/** Keeps editor DOM mounted so cursor, undo history and scroll survive switching. */
export class WorkbenchTabs<T> {
    readonly opened = document.createElement('div');
    private readonly openedDrawer = new Drawer({title: t('workbench.opened'), showHeader: false, collapsible: false,
        search: {label: t('workbench.findOpened'), mountLeading: container => {
            const home = windowNavigation({home: () => {this.closeOpenedDialog?.(); this.runNavigation('home');}});
            container.append(...home.buttons); return () => home.destroy();
        }, onChange: query => this.registry.setQuery(query)}});
    private readonly bar = document.createElement('div');
    private readonly barRow = document.createElement('div');
    private readonly sidebarToggle = document.createElement('button');
    private readonly tabViewport = new TabBarViewport(this.bar);
    private readonly body = document.createElement('div');
    private readonly navigation = document.createElement('div');
    private readonly maximizedTitleBar = contentTitleBar();
    private readonly restoreControl = navigationButton({icon: FILE_BROWSER_ICONS.restore, label: t('workbench.restore'), run: () => {
        if (this.container.dataset.maximized === 'true') this.restoreMaximized();
        else this.setMaximized(true);
    }});
    private readonly pinControl = navigationButton({icon: FILE_ICONS.pin, label: t('workbench.pin'), run: () => {
        if (this.current) this.pin(this.current.id);
    }});
    private readonly standalone: ReturnType<typeof compactNavigation>;
    private readonly emptyPanel = document.createElement('div');
    private readonly entries = new Map<string, WorkbenchTab<T>>();
    private readonly pinWrites = new WeakMap<WorkbenchTab<T>, Promise<void>>();
    private readonly visits = new WeakMap<WorkbenchTab<T>, number>();
    private readonly edited = new WeakSet<WorkbenchTab<T>>();
    private retentionTail = Promise.resolve();
    private readonly candidates = new WeakSet<WorkbenchTab<T>>();
    private readonly retainedCandidates = new WeakSet<WorkbenchTab<T>>();
    private readonly closed: { id: string; title: string }[] = [];
    private readonly selected = new Set<string>();
    private readonly metadataRevisions = new WeakMap<WorkbenchTab<T>, number>();
    private currentId?: string;
    private disposing = false;
    private opening = 0;
    private activation = 0;
    private readonly closing = new Map<string, Promise<void>>();
    private readonly abort = new AbortController();
    private pressedTabPointer?: number;
    private tabRenderPending = false;
    private statusPending = false;
    private tabReleaseFrame?: number;
    private readonly mobileViewport = window.matchMedia?.(MOBILE_NAVIGATION_QUERY);
    private readonly compactViews = new Map<ReturnType<typeof compactNavigation>, HTMLElement | undefined>();
    private openedDialog?: HTMLDialogElement;
    private closeOpenedDialog?: () => void;
    private readonly windowButtons = new Set<ReturnType<typeof openedButton>>();
    private readonly barWindows = openedButton(origin => this.showOpened(origin));
    private sidebarObserver?: MutationObserver;
    private readonly windowSubscribers = new Set<() => void>();
    private readonly navigationViews = new Set<ReturnType<typeof windowNavigation>>();
    private readonly titleBars = new Map<HTMLElement, ReturnType<typeof mountContentTitleBar>>();
    private readonly registry: WorkbenchWindows;
    private readonly headers = new WindowElements();
    private rows = new WindowElements();
    private readonly pages = new WindowPages(() => {
        this.openedDrawer.content.scrollTop = 0;
        this.rows = new WindowElements();
        this.renderWindows(this.registry.items());
    });
    private descriptions?: WindowDescriptions;
    private descriptionFrame?: number;
    private readonly editors = new Map<WorkbenchTab<T>, IEditor>();
    private readonly recovery = new Map<string, EditorRecoveryState>();
    private readonly recoveryFailures = new Map<string, unknown>();
    private recovering = false;
    private restoredMaximization = false;
    private unregisterWindows?: () => void;
    constructor(private readonly container: HTMLElement, private readonly actions: TabActions<T>, restored?: WorkbenchSnapshot['tabs'], private readonly windows?: WorkbenchWindowBinding) {
        this.registry = windows?.registry ?? new WorkbenchWindows();
        this.setupSidebarToggle();
        this.standalone = compactNavigation(this.navigation, '', () => {
            if (this.mobileViewport?.matches) {
                try { revealWorkspaceNavigation(container); }
                catch { navigateWorkspaceBack(container, this.actions.toggleSidebar); }
            } else if (this.actions.toggleSidebar) this.actions.toggleSidebar();
            else container.closest('.mm-layout')?.querySelector('.mm-sidebar')?.classList.toggle('is-collapsed');
        }, origin => this.showOpened(origin), this.navigationActions());
        this.mountControls(container);
        this.bindTabPointer();
        this.observeSidebar();
        this.restoreTabs(restored);
        this.mobileViewport?.addEventListener?.('change', () => {
            if (this.mobileViewport?.matches && !this.activeTitleBar()?.inlineWindowControls) this.setMaximized(false);
        }, {signal: this.abort.signal});
        container.addEventListener('keydown', event => this.keydown(event), { signal: this.abort.signal });
        this.unregisterWindows = this.registry.register(windows?.id ?? 'local', {items: () => this.windowItems(), count: () => this.displayedCount(),
            describe: () => this.describeOpened(), reopen: () => this.reopen()}, () => this.renderShared());
    }
    private mountControls(container: HTMLElement): void {
        container.classList.add('workbench-tabs'); this.bar.className = 'workbench-tabs__bar';
        this.bar.setAttribute('role', 'tablist'); this.bar.setAttribute('aria-label', t('workbench.tabs'));
        this.barRow.className = 'workbench-tabs__bar-row';
        this.barWindows.button.classList.add('workbench-tabs__bar-windows');
        this.barRow.append(this.bar, this.barWindows.button);
        this.body.className = 'workbench-tabs__body'; this.emptyPanel.className = 'workbench-tabs__panel';
        this.opened.className = 'workbench-tabs__opened'; this.opened.append(this.openedDrawer.element); this.body.append(this.emptyPanel);
        this.navigation.className = 'workbench-tabs__navigation';
        const header = this.maximizedTitleBar.element;
        header.classList.add('workbench-tabs__maximized-titlebar'); header.hidden = true;
        this.restoreControl.classList.add('workbench-tabs__restore');
        this.pinControl.classList.add('workbench-tabs__title-pin');
        container.append(this.navigation, this.barRow, header, this.body);
    }
    private restoreTabs(restored?: WorkbenchSnapshot['tabs']): void {
        const slot = this.actions.defaultWindow;
        for (const tab of restored ?? []) {
            if (this.entries.has(tab.id) || slot?.placeholder === false && tab.id === slot.id) continue;
            const entry = this.create(tab.id, tab.title, false, readWindowTimes(tab)); entry.pinned = tab.pinned;
            entry.defaultLabel = tab.defaultLabel;
            entry.context = tab.context; entry.location = tab.location; entry.conversationId = tab.conversationId;
        }
        if (slot && slot.placeholder !== false && !this.values().some(tab => tab.defaultLabel && !tab.pinned)) {
            const empty = this.get(slot.id) ?? this.create(slot.id, slot.title, false);
            this.activate(empty.id);
        }
    }
    get current(): WorkbenchTab<T> | undefined { return this.currentId ? this.entries.get(this.currentId) : undefined; }
    private bindTabPointer(): void {
        const view = this.bar.ownerDocument.defaultView!;
        const options = {signal: this.abort.signal, capture: true};
        this.bar.addEventListener('pointerdown', event => {
            if (event.button !== 0 || !(event.target instanceof Element) || !event.target.closest('.workbench-tabs__tab')) return;
            if (this.pressedTabPointer !== undefined && this.tabReleaseFrame === undefined) return;
            if (this.tabReleaseFrame !== undefined) view.cancelAnimationFrame(this.tabReleaseFrame);
            this.tabReleaseFrame = undefined;
            this.pressedTabPointer = event.pointerId;
        }, options);
        const release = (event: PointerEvent) => {
            if (event.pointerId === this.pressedTabPointer) this.releaseTabPointer(view);
        };
        view.addEventListener('pointerup', release, options);
        view.addEventListener('pointercancel', release, options);
        view.addEventListener('blur', () => {if (this.pressedTabPointer !== undefined) this.releaseTabPointer(view);}, options);
        this.abort.signal.addEventListener('abort', () => {
            if (this.tabReleaseFrame !== undefined) view.cancelAnimationFrame(this.tabReleaseFrame);
        }, {once: true});
    }
    private releaseTabPointer(view: Window): void {
        if (this.tabReleaseFrame !== undefined) return;
        // Keep the original click target mounted until click has reached the tab.
        this.tabReleaseFrame = view.requestAnimationFrame(() => {
            this.tabReleaseFrame = undefined;
            this.pressedTabPointer = undefined;
            if (this.tabRenderPending) this.renderShared();
        });
    }
    private observeSidebar(): void {
        const sidebar = this.container.closest('.mm-layout')?.querySelector<HTMLElement>('.mm-sidebar');
        const update = () => {this.container.dataset.sidebarVisible = String(!!sidebar && !sidebar.hidden && !sidebar.classList.contains('is-collapsed'));};
        update(); if (!sidebar) return;
        this.sidebarObserver = new MutationObserver(update);
        this.sidebarObserver.observe(sidebar, {attributes: true, attributeFilter: ['class', 'hidden']});
    }
    get windowManagement(): WindowManagementOptions {
        return {open: origin => this.showOpened(origin), count: () => this.windowCount(),
            subscribe: changed => {this.windowSubscribers.add(changed); return () => {this.windowSubscribers.delete(changed);};}};
    }
    mountTitleBar(container: HTMLElement, parts: ContentTitleBarParts = {}, back?: () => void, inlineWindowControls = false): () => void {
        const view = mountContentTitleBar(container, parts, at => this.mountWindowList(at), back, () => {
            const tab = this.current;
            if (tab?.panel.contains(container)) this.pin(tab.id);
        }, inlineWindowControls);
        this.titleBars.set(container, view); view.update(this.titleBarState());
        this.restoreRememberedMaximization();
        this.syncTitleBarControls();
        return () => {
            if (this.titleBars.get(container) === view) this.titleBars.delete(container);
            view.destroy();
            this.syncTitleBarControls();
        };
    }
    private titleBarState() {
        const tab = this.current;
        return {title: tab?.title ?? '', context: tab?.context, dirty: tab?.dirty,
            pinned: this.container.dataset.maximized === 'true' ? undefined : tab?.pinned};
    }
    mountCompactNavigation(container: HTMLElement, context: string, back: () => void, label?: HTMLElement): () => void {
        const view = compactNavigation(container, context, back, origin => this.showOpened(origin), this.navigationActions());
        const anchor = document.createComment('draft title'), media = label && typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_NAVIGATION_QUERY) : undefined;
        label?.before(anchor);
        const update = () => {
            if (label && !media?.matches) anchor.after(label);
            const custom = media?.matches ? label : undefined;
            this.compactViews.set(view, custom); view.update(this.current?.title ?? '', this.windowCount(), undefined, custom, this.canGoUp());
        };
        media?.addEventListener('change', update); update();
        return () => {media?.removeEventListener('change', update); if (label) anchor.replaceWith(label);
            this.compactViews.delete(view); view.destroy();};
    }
    mountWindowList(container: HTMLElement, withNavigation = true): () => void {
        const navigation = withNavigation ? windowNavigation(this.navigationActions()) : undefined;
        if (navigation) {this.navigationViews.add(navigation); navigation.update(this.canGoUp()); container.append(...navigation.buttons);}
        const view = openedButton(origin => this.showOpened(origin)); container.append(view.button);
        this.windowButtons.add(view); view.update(this.windowCount());
        return () => {this.windowButtons.delete(view); view.destroy(); if (navigation) {this.navigationViews.delete(navigation); navigation.destroy();}};
    }
    private canGoUp(): boolean {
        const tab = this.current;
        return !!tab && !this.isEmpty(tab) && (this.actions.canGoUp?.(tab) ?? (tab.id.startsWith('/') && tab.id !== '/'));
    }
    private navigationActions() {
        return {parent: () => this.runNavigation('parent')};
    }
    private runNavigation(kind: 'home' | 'parent'): void {
        const tab = this.current;
        if (kind === 'parent' && (!tab || !this.canGoUp())) return;
        const operationId = randomUUID(), started = performance.now();
        const task = async () => {
            try {
                if (kind === 'home') {
                    if (this.windows?.showNavigation) await this.windows.showNavigation();
                    else revealWorkspaceNavigation(this.container);
                }
                else if (this.actions.parent) await this.actions.parent(tab!);
                else await this.actions.activate(tab!.id.slice(0, tab!.id.lastIndexOf('/')) || '/');
                navigationLog.debug('window.navigate', {operationId, operation: kind, stage: 'navigate', result: 'success', durationMs: Math.round(performance.now() - started)});
            } catch (error) {
                navigationLog.warn('window.navigate', {operationId, operation: kind, stage: 'navigate', result: 'failure',
                    code: String((error as {code?: string})?.code ?? 'WINDOW_NAVIGATION_FAILED'), durationMs: Math.round(performance.now() - started)});
                throw error;
            }
        };
        this.run(task());
    }
    private showOpened(origin?: HTMLElement): void {
        if (this.openedDialog?.open) return;
        this.closeOpenedDialog?.();
        origin ??= document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        const dialog = document.createElement('dialog'); dialog.className = 'workbench-opened-sheet';
        dialog.setAttribute('aria-label', t('workbench.opened'));
        const heading = document.createElement('strong'); heading.textContent = t('workbench.opened');
        const close = this.button(t('action.close'), () => this.closeOpenedDialog?.());
        decorateButton(close, FILE_BROWSER_ICONS.close, t('action.close'), true);
        const header = document.createElement('div'); header.className = 'workbench-opened-sheet__header'; header.append(heading, close);
        this.mountOpenedDialog(dialog, header, origin);
        dialog.showModal();
        this.opened.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
        this.descriptions = new WindowDescriptions(() => dialog.open, this.openedDrawer.content);
        this.renderShared();
        void this.registry.refreshPins().catch(error => this.registry.report(error));
    }
    private mountOpenedDialog(dialog: HTMLDialogElement, header: HTMLElement, origin?: HTMLElement): void {
        const placeholder = document.createComment('opened documents'); this.opened.before(placeholder);
        const footer = document.createElement('footer'); footer.className = 'workbench-opened-sheet__navigation';
        const panel = document.createElement('section'); panel.className = 'workbench-opened-sheet__panel';
        panel.setAttribute('aria-label', t('workbench.opened')); panel.append(header, this.opened);
        dialog.append(panel, footer); document.body.append(dialog); this.openedDialog = dialog;
        let released = false, releaseNavigation: (() => void) | undefined;
        const releaseKeyboard = bindOpenedKeyboardNavigation(dialog, this.openedDrawer.content);
        const release = () => {
            if (released) return; released = true; releaseKeyboard(); releaseNavigation?.();
            this.descriptions?.reset(); this.descriptions = undefined;
            this.openedDrawer.content.querySelectorAll('[data-opened-pin]').forEach(row => row.remove());
            placeholder.replaceWith(this.opened); dialog.remove(); this.openedDialog = undefined; this.closeOpenedDialog = undefined;
            if (this.opened.parentElement?.hidden) this.releaseRows();
            const fallback = this.current?.panel.querySelector<HTMLButtonElement>('.workbench-window-list');
            if (!document.activeElement?.closest('.workbench-tabs[data-maximized="true"]')) {
                (origin?.isConnected && !origin.closest('[hidden]') ? origin : fallback)?.focus();
            }
        };
        this.closeOpenedDialog = () => {dialog.close(); release();};
        releaseNavigation = this.mountOpenedNavigation(footer, this.closeOpenedDialog);
        dialog.addEventListener('click', event => {if (event.target === dialog) this.closeOpenedDialog?.();});
        dialog.addEventListener('close', release, {once: true});
    }
    private mountOpenedNavigation(footer: HTMLElement, close: () => void): () => void {
        const media = window.matchMedia?.(MOBILE_NAVIGATION_QUERY);
        let release: (() => void) | undefined;
        const update = () => {
            release?.(); release = undefined;
            if (media?.matches) release = this.windows?.registry.mountNavigation(footer, close);
            footer.hidden = !release;
        };
        update(); media?.addEventListener('change', update);
        return () => {media?.removeEventListener('change', update); release?.();};
    }
    private describeOpened(): void {
        const queue = new WindowDescriptions(() => !this.disposing);
        for (const tab of this.displayed()) {
            const item = this.description(tab);
            if (item) queue.add(item);
        }
    }
    private description(tab: WorkbenchTab<T>): WindowDescription | undefined {
        const describe = this.actions.describe;
        if (!describe || tab.location || this.isEmpty(tab)) return;
        const {id} = tab, revision = this.metadataRevisions.get(tab);
        const current = () => !this.disposing && this.get(id) === tab && this.metadataRevisions.get(tab) === revision;
        return {key: tab, read: async () => {
            if (!current()) return;
            const info = await describe(tab);
            if (current()) {Object.assign(tab, info); this.scheduleDescriptions();}
        }};
    }
    private scheduleDescriptions(): void {
        this.descriptionFrame ??= requestAnimationFrame(() => {
            this.descriptionFrame = undefined;
            this.render();
        });
    }
    private async activateOpened(id: string, alreadyActive = false): Promise<void> {
        if (!alreadyActive) await this.requestActivate(id);
        document.querySelectorAll<HTMLDialogElement>('.workbench-opened-sheet[open]').forEach(dialog => dialog.close());
    }
    showLoading(signal: AbortSignal, retry?: () => void): () => void {
        if (signal.aborted) return () => {};
        const status = document.createElement('div');
        status.className = 'workbench-tabs__loading';
        status.setAttribute('role', 'status');
        status.textContent = t('status.loading');
        this.body.append(status);
        const timer = setTimeout(() => {
            status.textContent = t('workbench.tabSlow');
            if (!retry) return;
            const button = document.createElement('button');
            button.type = 'button'; button.textContent = t('application.retry');
            button.onclick = () => {button.disabled = true; retry();};
            status.append(button);
        }, 2000);
        const finish = () => {
            signal.removeEventListener('abort', finish);
            clearTimeout(timer); status.remove();
        };
        signal.addEventListener('abort', finish, {once: true});
        return finish;
    }
    get content(): HTMLElement { return this.current?.panel ?? this.emptyPanel; }
    get(id: string): WorkbenchTab<T> | undefined { return this.entries.get(id); }
    isClosing(id: string): boolean { return this.closing.has(id); }
    private isEmpty(tab: WorkbenchTab<T>): boolean { return tab.id === this.actions.defaultWindow?.id; }
    private canCloseTab(tab: WorkbenchTab<T>): boolean {
        return !this.isEmpty(tab) || this.displayed().some(entry => entry !== tab && !this.isClosing(entry.id));
    }
    private hasDisplayed(): boolean {
        for (const tab of this.entries.values()) if (!this.candidates.has(tab)) return true;
        return false;
    }
    values(): WorkbenchTab<T>[] { return [...this.entries.values()]; }
    private displayed(): WorkbenchTab<T>[] { return this.values().filter(tab => !this.candidates.has(tab)); }
    private displayedCount(): number {
        let count = 0;
        for (const tab of this.entries.values()) if (!this.candidates.has(tab)) count++;
        return count;
    }
    snapshot(): NonNullable<WorkbenchSnapshot['tabs']> {
        return this.displayed().filter(tab => !tab.preview && (!this.isEmpty(tab) || tab.pinned)).map(tab => this.snapshotTab(tab));
    }
    private snapshotTab({id, title, pinned, defaultLabel, conversationId, context, location, createdAt, modifiedAt, accessedAt}: WorkbenchTab<T>): NonNullable<WorkbenchSnapshot['tabs']>[number] {
        const synced = this.windows?.registry.pinned(this.windows.id, id);
        return {id, title, ...readWindowTimes({createdAt, modifiedAt, accessedAt}), pinned: pinned && (synced === undefined || !!defaultLabel),
            ...(defaultLabel ? {defaultLabel} : {}), ...(conversationId ? {conversationId} : {}), ...(context ? {context} : {}), ...(location ? {location} : {})};
    }
    async open(id: string, title: string, preview = true, candidate = false): Promise<WorkbenchTab<T>> {
        ++this.opening; this.syncViewState();
        try {
            const closing = this.closing.get(id);
            if (closing) await closing;
            const existing = this.get(id);
            if (existing) {
                if (candidate && !existing.value) {
                    this.candidates.add(existing);
                    this.retainedCandidates.add(existing);
                }
                this.activate(id); return existing;
            }
            const previous = !candidate && this.values().find(tab => tab.preview && !tab.defaultLabel
                && !this.actions.retention?.(tab) && this.canAutoClose(tab));
            if (previous) await this.close(previous.id, false);
            const tab = this.create(id, title, preview);
            if (candidate) this.candidates.add(tab);
            this.activate(id); return tab;
        } finally { --this.opening; this.syncViewState(); }
    }
    async claimEmpty(tab: WorkbenchTab<T>): Promise<void> {
        const slot = this.actions.defaultWindow;
        const empty = slot && this.get(slot.id);
        if (!empty || empty === tab) return;
        if (empty.pinned) await this.savePin(tab, true);
        if (this.get(empty.id) === empty) await this.close(empty.id, false);
    }
    async commitDefault(tab: WorkbenchTab<T>, label: string): Promise<void> {
        const slot = this.actions.defaultWindow;
        if (!slot) return;
        const previous = this.values().filter(entry => entry !== tab && (this.isEmpty(entry)
            || entry.defaultLabel && !entry.conversationId && !this.actions.retention?.(entry)));
        const stage = {operationId: randomUUID(), started: performance.now()};
        await this.defaultOperation(stage, 'replace', async () => {
            const empty = this.get(slot.id);
            await Promise.all(previous.map(entry => this.pinWrites.get(entry)?.catch(() => {})));
            const useEmpty = !!empty && !tab.pinned;
            if (useEmpty && empty.pinned) await this.savePin(tab, true);
            for (const entry of previous) {
                if (entry === empty ? useEmpty : !entry.pinned && !tab.pinned && this.canAutoClose(entry)) await this.close(entry.id, false);
            }
            tab.defaultLabel = label;
            if (this.actions.retention?.(tab)) tab.preview = false;
            this.publishCandidate(tab);
        });
        await this.trimRecent(tab);
    }
    publishCandidate(tab: WorkbenchTab<T>): void {
        this.candidates.delete(tab); this.retainedCandidates.delete(tab);
        this.render(); this.tabViewport.reveal();
    }
    async discardCandidate(tab: WorkbenchTab<T>, origin?: WorkbenchTab<T>): Promise<boolean> {
        if (!this.candidates.has(tab)) return false;
        if (this.retainedCandidates.has(tab)) await this.resetCandidate(tab);
        else await this.close(tab.id, false);
        if (origin && this.get(origin.id) === origin) this.activate(origin.id);
        return true;
    }
    private async resetCandidate(tab: WorkbenchTab<T>): Promise<void> {
        await this.actions.dispose(tab);
        this.editors.delete(tab);
        tab.subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
        tab.panel.replaceChildren();
        tab.value = undefined;
        tab.dirty = tab.failed = false;
        this.publishCandidate(tab);
    }
    private async defaultOperation<TValue>(trace: {operationId: string; started: number}, stage: string, work: () => TValue | Promise<TValue>): Promise<TValue> {
        const fields = {operationId: trace.operationId, stage};
        try {
            const value = await work();
            navigationLog.debug('window.default', {...fields, result: 'success', durationMs: Math.round(performance.now() - trace.started)});
            return value;
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            navigationLog.warn('window.default', {...fields, result: 'failure', durationMs: Math.round(performance.now() - trace.started),
                code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : 'WINDOW_UPDATE_FAILED'});
            throw error;
        }
    }
    private create(id: string, title: string, preview: boolean, times?: WindowTimes): WorkbenchTab<T> {
        const panel = document.createElement('div'); panel.className = 'workbench-tabs__panel'; panel.hidden = true;
        const now = Date.now();
        const tab: WorkbenchTab<T> = { ...(times ?? {createdAt: now, modifiedAt: now}), id, title, preview, pinned: false, dirty: false, failed: false, panel, subscriptions: [] };
        this.entries.set(id, tab); return tab;
    }
    activate(id: string): void {
        this.container.dataset.workbenchActivation = String(++this.activation);
        const tab = this.get(id);
        if (tab) {tab.accessedAt = Date.now(); this.visits.set(tab, this.activation);}
        if (this.currentId !== id) {
            this.setMaximized(false);
            if (this.current) this.current.panel.hidden = true;
        }
        this.currentId = id; this.emptyPanel.hidden = true;
        if (tab) {
            if (!tab.panel.parentElement) this.body.append(tab.panel);
            tab.panel.hidden = false;
        }
        this.render(); this.tabViewport.reveal();
    }
    keep(id: string): void { const tab = this.get(id); if (tab?.preview) { tab.preview = false; this.render(); } }
    pin(id: string): void {
        const tab = this.get(id); if (!tab || this.candidates.has(tab) || this.isClosing(id)) return;
        const work = this.savePin(tab, !tab.pinned);
        this.run(work.then(() => tab.pinned ? undefined : this.trimRecent(tab)));
    }
    private canAutoClose(tab: WorkbenchTab<T>): boolean {
        const editor = this.editors.get(tab);
        return !tab.pinned && !tab.dirty && !tab.failed && !this.hasPendingWindowOperation(tab)
            && !editor?.isDirty?.() && editor?.canAutoClose?.() !== false && this.actions.canEvict?.(tab) !== false;
    }
    private canEvict(tab: WorkbenchTab<T>, group: RetentionGroup): boolean {
        if (this.edited.has(tab) || !this.canAutoClose(tab)) return false;
        return group !== 'file' || (tab.modifiedAt ?? 0) <= (tab.createdAt ?? 0);
    }
    private hasPendingWindowOperation(tab: WorkbenchTab<T>): boolean {
        return this.pinWrites.has(tab) || this.recovery.has(tab.id) || this.isClosing(tab.id);
    }
    trimRecent(opened: WorkbenchTab<T>): Promise<void> {
        const group = this.actions.retention?.(opened);
        if (!group) return Promise.resolve();
        const work = this.retentionTail.then(() => this.evictExcess(group));
        this.retentionTail = work.catch(() => {});
        return work;
    }
    private async evictExcess(group: RetentionGroup): Promise<void> {
        if (this.disposing || this.recovering) return;
        const eligible = this.displayed().filter(tab => this.actions.retention?.(tab) === group && this.canEvict(tab, group));
        const excess = eligible.length - retentionLimits[group];
        if (excess <= 0) return;
        const started = performance.now(), operationId = randomUUID();
        eligible.sort((a, b) => (a.accessedAt ?? a.createdAt ?? 0) - (b.accessedAt ?? b.createdAt ?? 0)
            || (this.visits.get(a) ?? 0) - (this.visits.get(b) ?? 0));
        let count = 0;
        for (const tab of eligible) {
            if (count >= excess || this.disposing || this.recovering) break;
            if (tab === this.current || this.get(tab.id) !== tab || !this.canEvict(tab, group)) continue;
            if (await this.evictRecent(tab, {operationId, group, started})) ++count;
        }
        navigationLog.debug('window.retention', {operationId, group, stage: 'trim', result: 'complete', count,
            durationMs: Math.round(performance.now() - started)});
    }
    private async evictRecent(tab: WorkbenchTab<T>, trace: {operationId: string; group: RetentionGroup; started: number}): Promise<boolean> {
        try {await this.close(tab.id); return true;}
        catch (error) {
            const code = (error as {code?: unknown})?.code;
            navigationLog.warn('window.retention', {operationId: trace.operationId, group: trace.group, stage: 'close', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : 'WINDOW_CLOSE_FAILED',
                durationMs: Math.round(performance.now() - trace.started)});
            return false;
        }
    }
    private savePin(tab: WorkbenchTab<T>, pinned: boolean): Promise<void> {
        const pending = this.pinWrites.get(tab);
        if (pending) return pending;
        const {id} = tab;
        const saved = this.windows && !this.isEmpty(tab) && !id.startsWith('draft:') && this.windows.registry.setPin({
            workspace: this.windows.id, resource: id, title: tab.title,
            scope: this.actions.navigation, context: tab.context, location: tab.location, ...readWindowTimes(tab),
        }, pinned);
        if (!saved) {
            this.applyPin(tab, pinned); tab.preview = false; this.render();
            return Promise.resolve();
        }
        this.keep(id);
        const work = saved.finally(() => {if (this.pinWrites.get(tab) === work) this.pinWrites.delete(tab);});
        this.pinWrites.set(tab, work);
        return work;
    }
    private applyPin(tab: WorkbenchTab<T>, pinned: boolean): void {
        tab.pinned = pinned;
        if (pinned) {tab.preview = false; this.selected.delete(tab.id);}
    }
    private syncPins(): void {
        if (!this.windows) return;
        const {id, registry} = this.windows;
        for (const tab of this.values()) {
            if (this.isEmpty(tab) || tab.id.startsWith('draft:')) continue;
            const pinned = registry.pinned(id, tab.id);
            if (pinned !== undefined) this.applyPin(tab, pinned);
        }
    }
    title(id: string, title: string): void { const tab = this.get(id); if (tab && tab.title !== title) { tab.title = title; tab.modifiedAt = Date.now(); this.render(); } }
    context(id: string, context?: string): void { this.updateMetadata(id, 'context', context); }
    setNavigationLabel(id: string, label: HTMLElement): void {
        const tab = this.get(id); if (tab) { tab.navigationLabel = label; this.render(); }
    }
    location(id: string, location: string): void { this.updateMetadata(id, 'location', location); }
    private updateMetadata(id: string, field: 'context' | 'location', value?: string): void {
        const tab = this.get(id);
        if (!tab || tab[field] === value) return;
        tab[field] = value;
        this.metadataRevisions.set(tab, (this.metadataRevisions.get(tab) ?? 0) + 1);
        this.render();
    }
    setIcon(id: string, icon: string): void { const tab = this.get(id); if (tab && tab.icon !== icon) { tab.icon = icon; this.render(); } }
    setStatus(id: string, icon: string, tooltip: string): void {
        const tab = this.get(id);
        if (!tab || tab.statusIcon === icon && tab.statusTooltip === tooltip) return;
        tab.statusIcon = icon;
        tab.statusTooltip = tooltip;
        if (this.statusPending) return;
        this.statusPending = true;
        queueMicrotask(() => { if (this.statusPending) this.render(); });
    }
    rename(id: string, next: string, title: string, defaultLabel?: string): void {
        const tab = this.get(id); if (!tab) return;
        if (next !== id && this.get(next)) throw new Error(`Tab already open: ${next}`);
        this.metadataRevisions.set(tab, (this.metadataRevisions.get(tab) ?? 0) + 1);
        const entries = [...this.entries].map(([key, value]) => [key === id ? next : key, value] as const);
        if (defaultLabel) tab.defaultLabel = defaultLabel;
        tab.id = next; tab.title = title; tab.modifiedAt = Date.now(); this.entries.clear(); for (const [key, value] of entries) this.entries.set(key, value);
        if (next !== id && this.recovery.has(id)) {this.recovery.set(next, this.recovery.get(id)!); this.recovery.delete(id);}
        if (next !== id && this.recoveryFailures.has(id)) {this.recoveryFailures.set(next, this.recoveryFailures.get(id)); this.recoveryFailures.delete(id);}
        if (this.selected.delete(id)) this.selected.add(next);
        if (this.currentId === id) {
            this.currentId = next;
            if (id !== next && this.container.dataset.maximized === 'true') this.saveMaximization(true);
        }
        this.render();
        if (id !== next && tab.defaultLabel) this.relocatePin(tab, id);
    }
    private relocatePin(tab: WorkbenchTab<T>, oldResource: string): void {
        const binding = this.windows;
        if (!binding) return;
        const bookmark = {workspace: binding.id, resource: tab.id, title: tab.title, scope: this.actions.navigation,
            context: tab.context, location: tab.location, ...readWindowTimes(tab)};
        const previous = this.pinWrites.get(tab);
        const move = async () => {
            await previous?.catch(() => {});
            if (!binding.registry.pinned(binding.id, oldResource)) return;
            await binding.registry.setPin(bookmark, true);
            await binding.registry.setPin({...bookmark, resource: oldResource}, false);
        };
        const work = move().finally(() => {if (this.pinWrites.get(tab) === work) this.pinWrites.delete(tab);});
        this.pinWrites.set(tab, work);
        this.run(work);
    }
    bind(tab: WorkbenchTab<T>, editor?: IEditor): void {
        if (editor) {
            this.editors.set(tab, editor);
            this.restoreEditorState(tab, editor);
        }
        if (!editor?.on) return;
        tab.subscriptions.push(editor.on('interactiveChange', () => {
            if (tab.dirty && !tab.preview && this.edited.has(tab)) return;
            this.edited.add(tab); tab.preview = false; tab.dirty = true; this.render();
        }), editor.on('saved', () => { tab.modifiedAt = Math.max(Date.now(), (tab.createdAt ?? 0) + 1); tab.dirty = false; tab.failed = false; this.render(); }),
        editor.on('saveError', error => { tab.preview = false; tab.dirty = true; tab.failed = true; this.render(); this.actions.error(error); }));
    }
    private restoreEditorState(tab: WorkbenchTab<T>, editor: IEditor): void {
        const state = this.recovery.get(tab.id);
        if (!state) return;
        try {
            restoreEditor(editor, tab.panel, state); this.recovery.delete(tab.id); this.recoveryFailures.delete(tab.id);
        } catch (error) {this.recoveryFailures.set(tab.id, error); throw error;}
    }
    captureRecovery(): TabsRecovery {
        if (this.isOpening()) throw Object.assign(new Error(t('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
        const editors = new Map(this.recovery);
        for (const [tab, editor] of this.editors) if (!editors.has(tab.id)) editors.set(tab.id, captureEditor(editor, tab.panel));
        return {tabs: this.values().map(tab => this.snapshotTab(tab)), editors};
    }
    restoreRecovery(snapshot: unknown): void {
        const state = snapshot as TabsRecovery;
        for (const item of state.tabs) {
            const tab = this.get(item.id) ?? this.create(item.id, item.title, false, readWindowTimes(item));
            Object.assign(tab, item);
        }
        for (const [id, editor] of state.editors) this.recovery.set(id, editor);
        for (const [tab, editor] of this.editors) this.restoreEditorState(tab, editor);
        this.render();
    }
    suspendForRecovery(): void { this.recovering = true; for (const editor of this.editors.values()) editor.suspendForRecovery?.(); }
    assertRecovery(): void {
        if (!this.current || !this.recovery.has(this.current.id)) return;
        if (this.recoveryFailures.has(this.current.id)) throw this.recoveryFailures.get(this.current.id);
        throw Object.assign(new Error(t('httpApp.recoveryRestorePending')), {code: 'RECOVERY_RESTORE_INCOMPLETE'});
    }
    close(id: string, record = true, batch?: WindowCloseBatch): Promise<void> {
        const pending = this.closing.get(id); if (pending) return pending;
        const tab = this.get(id); if (!tab || record && !this.canCloseTab(tab)) return Promise.resolve();
        const closing = record && this.isEmpty(tab)
            ? this.defaultOperation({operationId: randomUUID(), started: performance.now()}, 'close', () => this.closeNow(id, record, batch))
            : this.closeNow(id, record, batch);
        const task = closing.finally(() => this.closing.delete(id));
        this.closing.set(id, task); return task;
    }
    private async closeNow(id: string, record: boolean, batch?: WindowCloseBatch): Promise<void> {
        const tab = this.get(id); if (!tab) return;
        try { await this.actions.dispose(tab); }
        catch (error) { if (!this.recovering) {tab.preview = false; tab.failed = true; this.render(); throw error;} }
        this.windows?.registry.rememberPinTimes(this.windows.id, tab.id, readWindowTimes(tab));
        tab.subscriptions.forEach(unsubscribe => unsubscribe()); tab.panel.remove(); this.entries.delete(tab.id);
        this.editors.delete(tab); this.recovery.delete(tab.id);
        this.recoveryFailures.delete(tab.id);
        this.selected.delete(tab.id);
        if (record && !tab.preview && !this.isEmpty(tab)) { this.closed.push({ id: tab.id, title: tab.title }); this.registry.noteClosed(this.windows?.id ?? 'local'); }
        const slot = this.actions.defaultWindow;
        if (record && slot && slot.placeholder !== false && !this.get(slot.id) && !this.hasDisplayed()) this.create(slot.id, slot.title, false);
        if (this.currentId === tab.id) {
            this.setMaximized(false);
            this.currentId = undefined; this.emptyPanel.hidden = false;
            if (record) await this.activateAfterClose();
        }
        if (batch && !this.disposing) batch.changed(this.actions.changed);
        else this.render();
    }
    private async activateAfterClose(): Promise<void> {
        const next = this.displayed().at(-1);
        if (next && !this.isEmpty(next)) {await this.actions.activate(next.id); return;}
        if (next) this.activate(next.id);
        this.actions.empty();
    }
    private run(task: Promise<unknown>): void { void task.catch(error => {this.windows?.registry.report(error); this.actions.error(error);}); }
    private button(label: string, action: () => void, className = ''): HTMLButtonElement {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
        button.className = className; button.title = label; button.setAttribute('aria-label', label); button.onclick = action; return button;
    }
    private render(): void {
        this.statusPending = false;
        if (this.disposing || !this.unregisterWindows) return;
        this.registry.changed();
        this.actions.changed?.();
    }
    private setupSidebarToggle(): void {
        this.sidebarToggle.type = 'button'; this.sidebarToggle.className = 'workbench-tabs__sidebar-toggle';
        this.sidebarToggle.innerHTML = ACTION_ICONS.sidebar; this.sidebarToggle.title = t('workspace.sidebar.toggle');
        this.sidebarToggle.setAttribute('aria-label', this.sidebarToggle.title);
        this.sidebarToggle.onclick = () => {
            if (this.actions.toggleSidebar) this.actions.toggleSidebar();
            else this.container.closest('.mm-layout')?.querySelector('.mm-sidebar')?.classList.toggle('is-collapsed');
        };
    }
    private renderShared(): void {
        if (this.pressedTabPointer !== undefined) {this.tabRenderPending = true; return;}
        this.tabRenderPending = false;
        if (this.windows && !this.windows.isActive()) this.setMaximized(false);
        else this.restoreRememberedMaximization();
        const items = this.registry.items();
        this.updateControls(items.length);
        this.tabViewport.render(items.length, items.findIndex(item => item.active), (start, end, before, after) => {
            if (this.pressedTabPointer !== undefined) {this.tabRenderPending = true; return;}
            const focus = captureFocus(this.bar);
            const nodes = this.headers.collect(() => items.slice(start, end).map((item, offset) => {
                const header = item.header(this.headers);
                const label = header.querySelector('[role=tab]');
                label?.setAttribute('aria-posinset', String(start + offset + 1));
                label?.setAttribute('aria-setsize', String(items.length));
                return header;
            }));
            if (before && after) { nodes.unshift(before); nodes.push(after); }
            reconcileWindows(this.bar, [this.sidebarToggle, ...nodes]);
            restoreFocus(this.bar, focus);
        });
        if (this.mobileViewport?.matches && this.openedDialog?.open && !items.length
            && this.openedDrawer.content.querySelector('[data-opened-id]')) this.closeOpenedDialog?.();
        if (this.opened.parentElement?.hidden || this.windows && !this.opened.parentElement) return;
        this.renderWindows(items);
    }
    private updateControls(count: number): void {
        this.syncViewState();
        const up = this.canGoUp();
        this.standalone.update(this.current?.title ?? '', count, this.current?.context, this.current?.navigationLabel, up);
        this.updateTitleBars();
        this.barWindows.update(count);
        for (const view of this.navigationViews) view.update(up);
        for (const view of this.windowButtons) view.update(count);
        for (const changed of this.windowSubscribers) changed();
        for (const [view, label] of this.compactViews) view.update(this.current?.title ?? '', count, undefined, label, up);
    }
    private releaseRows(): void {
        this.rows = new WindowElements();
        this.openedDrawer.content.replaceChildren();
    }
    private openedControls(items: WorkbenchWindow[]): HTMLElement[] {
        const toolbar = this.openedToolbar(items);
        toolbar.append(this.openedSortControl());
        this.appendOpenedActions(toolbar);
        if (!this.registry.error) return [toolbar];
        const notice = document.createElement('p'); notice.setAttribute('role', 'alert'); notice.className = 'workbench-tabs__error';
        notice.textContent = this.registry.error;
        notice.append(this.button(t('action.close'), () => this.registry.clearError()));
        return [notice, toolbar];
    }
    private openedSortControl(): HTMLSelectElement {
        const select = document.createElement('select');
        select.setAttribute('aria-label', t('workbench.sortOpened'));
        for (const field of windowTimeFields) {
            const option = document.createElement('option');
            option.value = field; option.textContent = t(`workbench.${field}`);
            select.append(option);
        }
        select.value = this.registry.sort;
        select.onchange = () => {
            const field = windowTimeFields.find(value => value === select.value);
            if (!field) return;
            this.registry.setSort(field);
            if (this.openedDialog?.open) this.openedDrawer.content.querySelector('select')?.focus();
        };
        return select;
    }
    private appendOpenedActions(toolbar: HTMLElement): void {
        const actions = document.createElement('div'); actions.className = 'workbench-tabs__opened-actions';
        const reopen = this.button(t('workbench.reopen'), () => this.run(this.registry.reopen()), 'ui-nav-button');
        reopen.dataset.action = 'reopen-tab'; decorateButton(reopen, FILE_BROWSER_ICONS.reopen, t('workbench.reopen'), true);
        const saved = this.button(t('workbench.closeSaved'), () => this.run(this.registry.closeSaved()), 'ui-nav-button');
        saved.dataset.action = 'close-saved-tabs'; decorateButton(saved, FILE_BROWSER_ICONS.closeSaved, t('workbench.closeSaved'), true);
        const close = toolbar.querySelector<HTMLButtonElement>('[data-action=close-selected-tabs]')!; close.classList.add('ui-nav-button');
        actions.append(reopen, saved, close); toolbar.append(actions);
    }
    private windowCount(): number { return this.registry.count(); }
    private isCurrent(id: string): boolean { return id === this.currentId && (!this.windows || this.windows.isActive()); }
    private requestActivate(id: string): Promise<void> {
        const tab = this.get(id);
        if (tab && this.isEmpty(tab)) return this.activateEmpty(tab);
        return this.windows && !this.windows.isActive() ? this.windows.navigate(id) : this.actions.activate(id);
    }
    private async activateEmpty(tab: WorkbenchTab<T>): Promise<void> {
        if (this.windows && !this.windows.isActive()) await this.windows.showNavigation?.();
        if (this.current === tab) return;
        await this.actions.showEmpty?.();
        if (this.get(tab.id) !== tab) return;
        this.activate(tab.id);
        this.actions.empty();
    }
    private windowItems(): WorkbenchWindow[] {
        this.syncPins();
        const tabs = this.values();
        const resolve = createWindowIdResolver(tabs, this.actions.defaultWindow?.id, this.current);
        return tabs.filter(tab => !this.candidates.has(tab)).map(tab => this.windowItem(tab, resolve(tab)));
    }
    private windowItem(tab: WorkbenchTab<T>, id: string): WorkbenchWindow {
        const selected = this.selected.has(tab.id), active = this.isCurrent(tab.id);
        const inputs = [id, tab.id, tab.title, tab.context, tab.icon, tab.pinned, active, this.canCloseTab(tab)];
        return {id, resource: tab.id, workspace: this.windows?.id, title: tab.title, scope: this.actions.navigation,
            ...readWindowTimes(tab), context: tab.context, location: tab.location, pinned: tab.pinned, dirty: tab.dirty, failed: tab.failed,
            description: this.description(tab), selected, current: this.current === tab, selectableForClose: !this.isEmpty(tab), active, activate: () => this.requestActivate(tab.id),
            header: cache => cache.get(tab, [...inputs, tab.preview, tab.dirty, tab.failed, tab.statusIcon, tab.statusTooltip], () => this.tabHeader(tab, id)),
            row: cache => cache.get(tab, [...inputs, selected, tab.location, tab.createdAt, tab.modifiedAt, tab.accessedAt], () => this.openedRow(tab, id)),
            maximize: this.isEmpty(tab) ? undefined : () => this.maximizeOpened(tab.id),
            select: selected => { if (selected && !this.isEmpty(tab)) this.selected.add(tab.id); else this.selected.delete(tab.id); },
            close: async batch => {
                if (this.get(tab.id) !== tab || tab.pinned || this.pinWrites.has(tab)) return;
                if (batch?.savedOnly && !this.canAutoClose(tab)) return;
                await this.close(tab.id, true, batch);
            }};
    }
    private renderWindows(items: WorkbenchWindow[]): void {
        const registry = this.registry, content = this.openedDrawer.content;
        const focus = captureFocus(content), scroll = content.scrollTop;
        this.openedDrawer.setQuery(registry.query);
        const pins = this.openedDialog ? registry.unopenedPins(items) : [];
        const rows = [...items, ...pins.map(pin => ({...pin, pinned: true, row: () => this.pinnedRow(pin)}))];
        rows.sort((a, b) => compareWindows(a, b, registry.sort));
        const nodes = this.openedControls(items);
        this.descriptions?.reset();
        if (this.descriptions && registry.query.trim()) {
            for (const item of items) if (item.description) this.descriptions.add(item.description);
        }
        const page = this.pages.slice(rows, nodes, registry);
        const visible = this.rows.collect(() => page.map(item => {
            const row = item.row(this.rows);
            const hidden = !registry.matches(item);
            if (row.hidden !== hidden) row.hidden = hidden;
            if ('description' in item && item.description && !registry.query.trim()) this.descriptions?.watch(row, item.description);
            return row;
        }));
        nodes.push(...visible);
        if (!rows.length) {
            const message = document.createElement('p');
            message.setAttribute('role', 'status'); message.textContent = t('workbench.empty');
            nodes.push(message);
        }
        reconcileWindows(content, nodes);
        if (scroll > 0) content.scrollTop = scroll;
        restoreFocus(content, focus);
    }
    private pinnedRow(window: PinnedWindow): HTMLElement {
        const registry = this.registry;
        const row = document.createElement('div'); row.className = 'workbench-tabs__opened-row';
        row.dataset.openedPin = window.resource;
        const label = this.button(window.title, () => this.run(registry.openPin(window).then(() => this.closeOpenedDialog?.())), 'workbench-tabs__opened-label');
        decorateResourceButton(label, fileTypeIcon(window.title), window.title);
        this.openedLabel(label, window);
        const pin = this.button(t('workbench.unpin'), () => this.run(registry.setPin(window, false) ?? Promise.resolve()), 'workbench-tabs__opened-pin');
        decorateButton(pin, FILE_ICONS.pin, t('workbench.unpin'), true); pin.setAttribute('aria-pressed', 'true');
        row.append(label, pin, this.openedMaximizeButton(async () => {
            await registry.openPin(window);
            const opened = registry.items().find(item => item.active && item.workspace === window.workspace && item.resource === window.resource);
            if (opened?.maximize) await opened.maximize();
            else this.closeOpenedDialog?.();
        }));
        return row;
    }
    private openedToolbar(items: WorkbenchWindow[]): HTMLElement {
        const registry = this.registry, eligible = items.filter(item => item.selectableForClose && !item.pinned && registry.matches(item));
        const bar = document.createElement('div'); bar.className = 'workbench-tabs__opened-toolbar';
        const all = document.createElement('input'); all.type = 'checkbox'; all.setAttribute('aria-label', t('workbench.selectAllOpened'));
        all.checked = !!eligible.length && eligible.every(item => item.selected);
        all.indeterminate = !all.checked && eligible.some(item => item.selected); all.disabled = !eligible.length;
        all.onchange = () => registry.selectAll(all.checked);
        const label = document.createElement('label'); label.append(all, document.createTextNode(t('workbench.selectAllOpened')));
        const close = this.button(t('workbench.closeSelected'), () => this.run(registry.closeSelected()));
        close.dataset.action = 'close-selected-tabs'; const count = items.filter(item => item.selected).length;
        decorateButton(close, FILE_BROWSER_ICONS.close, `${t('workbench.closeSelected')} (${count})`, true); close.disabled = !count;
        bar.append(label, close); return bar;
    }
    private tabHeader(tab: WorkbenchTab<T>, id: string): HTMLElement {
        const selected = this.isCurrent(tab.id);
        const header = createWindowTab({
            windowId: id, title: tab.title, icon: tab.icon ?? fileTypeIcon(tab.title), selected,
            preview: tab.preview, context: tab.context, tooltip: tab.statusTooltip,
            status: tab.statusIcon ? {text: tab.statusIcon, label: tab.statusTooltip ?? ''} : undefined,
            state: {
                text: tab.failed ? '!' : tab.dirty ? '•' : '',
                label: tab.failed ? t('workbench.saveFailed') : tab.dirty ? t('workbench.pending') : tab.preview ? t('workbench.preview') : '',
            },
            actions: this.tabActions(tab, selected),
            classes: {root: 'workbench-tabs__tab', label: 'workbench-tabs__label', context: 'workbench-tabs__context',
                indicator: 'workbench-tabs__state', icon: 'workbench-icon', resourceIcon: 'file-type-icon'},
            activate: () => this.run(this.requestActivate(tab.id)), close: () => this.run(this.close(tab.id)),
            keep: () => this.keep(tab.id), showMenu: (_windowId, event) => this.openTabMenu(event, tab),
        });
        header.dataset.resource = tab.id;
        return header;
    }
    private tabActions(tab: WorkbenchTab<T>, selected: boolean): WindowTabAction[] {
        const actions: WindowTabAction[] = [{label: t(tab.pinned ? 'workbench.unpin' : 'workbench.pin'),
            icon: FILE_ICONS.pin, className: 'workbench-tabs__pin', pressed: tab.pinned, run: () => this.pin(tab.id)}];
        if (tab.preview) actions.push({label: t('workbench.keep'), icon: FILE_BROWSER_ICONS.keep,
            className: 'workbench-tabs__keep', run: () => this.keep(tab.id)});
        if (selected && !this.isEmpty(tab)) actions.push({label: t('workbench.maximize'), icon: FILE_BROWSER_ICONS.maximize,
            className: 'workbench-tabs__maximize', run: () => this.setMaximized(true)});
        if (this.canCloseTab(tab)) actions.push({label: t('workbench.close'), icon: FILE_BROWSER_ICONS.close,
            className: 'workbench-tabs__close', run: () => this.run(this.close(tab.id))});
        return actions;
    }
    private openTabMenu(event: MouseEvent, tab: WorkbenchTab<T>): void {
        const others = this.displayed().some(entry => entry.id !== tab.id && !entry.pinned && this.canCloseTab(entry));
        showTabContextMenu(event, [
            {label: t(tab.pinned ? 'workbench.unpin' : 'workbench.pin'), run: () => this.pin(tab.id)},
            ...(tab.preview ? [{label: t('workbench.keep'), run: () => this.keep(tab.id)}] : []),
            ...(this.canCloseTab(tab) ? [{label: t('workbench.close'), run: () => this.run(this.close(tab.id))}] : []),
            {label: t('workbench.closeOthers'), disabled: !others, run: () => this.run(this.closeOthers(tab.id))},
            {label: t('workbench.closeSaved'), run: () => this.run(this.registry.closeSaved())},
        ]);
    }
    private async closeOthers(keepId: string): Promise<void> {
        for (const tab of this.displayed()) if (tab.id !== keepId && !tab.pinned) await this.close(tab.id);
    }
    private updateTitleBars(): void {
        const state = this.titleBarState();
        for (const view of this.titleBars.values()) view.update(state);
        this.syncTitleBarControls();
    }
    private activeTitleBar() {
        const panel = this.current?.panel;
        for (const [root, view] of this.titleBars) {
            if (panel?.contains(root) && !root.closest('[hidden]')) return view;
        }
    }
    private syncTitleBarControls(): void {
        const tab = this.current, fallback = this.maximizedTitleBar;
        const maximized = this.container.dataset.maximized === 'true', header = this.activeTitleBar();
        const previousParent = this.restoreControl.parentElement;
        if (!tab || (!maximized && !header?.inlineWindowControls)) {
            previousParent?.removeAttribute('data-window-controls');
            this.restoreControl.remove(); this.pinControl.remove(); fallback.element.hidden = true;
            return;
        }
        const actions = header?.windowActions ?? fallback.actions;
        fallback.element.hidden = !!header;
        if (!header) fallback.update(this.titleBarState());
        this.syncWindowControl(maximized);
        if (previousParent !== actions) {
            previousParent?.removeAttribute('data-window-controls');
            const focused = document.activeElement;
            const control = [this.pinControl, this.restoreControl].find(button => button === focused);
            actions.append(this.pinControl, this.restoreControl);
            control?.focus();
        }
        actions.dataset.windowControls = 'true';
        const label = t(tab.pinned ? 'workbench.unpin' : 'workbench.pin');
        this.pinControl.title = label;
        this.pinControl.setAttribute('aria-label', label);
        this.pinControl.setAttribute('aria-pressed', String(tab.pinned));
    }
    private syncWindowControl(maximized: boolean): void {
        const control = this.restoreControl;
        if (control.classList.contains('workbench-tabs__restore') === maximized) return;
        control.classList.toggle('workbench-tabs__restore', maximized);
        control.classList.toggle('workbench-tabs__title-maximize', !maximized);
        control.innerHTML = maximized ? FILE_BROWSER_ICONS.restore : FILE_BROWSER_ICONS.maximize;
        const label = t(maximized ? 'workbench.restore' : 'workbench.maximize');
        control.title = label; control.setAttribute('aria-label', label);
    }
    private restoreRememberedMaximization(): void {
        const binding = this.windows, tab = this.current;
        if (this.disposing || this.restoredMaximization || !tab || this.isEmpty(tab) || !binding?.isActive()) return;
        const remembered = binding.maximization?.current;
        if (remembered?.workspace !== binding.id || remembered.resource !== tab.id || binding.recoveryResource?.() !== tab.id) return;
        this.setMaximized(true, 'recovery');
        this.restoredMaximization = this.container.dataset.maximized === 'true';
    }
    private saveMaximization(maximized: boolean): void {
        const binding = this.windows, resource = this.currentId;
        if (!binding || !resource || this.disposing) return;
        if (maximized) binding.maximization?.remember(binding.id, resource);
        else binding.maximization?.forget(binding.id, resource);
    }
    private setMaximized(maximized: boolean, source: 'interaction' | 'recovery' = 'interaction'): void {
        if (maximized && this.mobileViewport?.matches && !this.activeTitleBar()?.inlineWindowControls) return;
        if (maximized === (this.container.dataset.maximized === 'true')) return;
        const started = performance.now();
        this.navigation.hidden = maximized;
        if (maximized) {
            this.container.dataset.maximized = 'true';
            this.barRow.remove();
        } else {
            delete this.container.dataset.maximized;
            this.maximizedTitleBar.element.before(this.barRow);
            this.tabViewport.reveal();
        }
        if (source === 'interaction') this.saveMaximization(maximized);
        this.updateTitleBars();
        if (maximized && source === 'interaction') {
            const menu = this.restoreControl.closest('details');
            if (menu && !menu.open) menu.querySelector('summary')?.focus();
            else this.restoreControl.focus();
        }
        navigationLog.debug('window.maximize', {operationId: randomUUID(), stage: source === 'recovery' ? 'recover' : maximized ? 'enter' : 'restore',
            result: 'success', durationMs: Math.round(performance.now() - started)});
    }
    private restoreMaximized(): void {
        const restoreHadFocus = document.activeElement === this.restoreControl;
        this.setMaximized(false);
        if (restoreHadFocus && !this.restoreControl.isConnected) this.bar.querySelector<HTMLButtonElement>('.workbench-tabs__maximize')?.focus();
    }
    private openedRow(tab: WorkbenchTab<T>, id: string): HTMLElement {
        const row = document.createElement('div'); row.className = 'workbench-tabs__opened-row'; row.dataset.openedId = id; row.dataset.resource = tab.id;
        row.classList.toggle('is-active', this.isCurrent(tab.id));
        const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = this.selected.has(tab.id); checkbox.disabled = tab.pinned || this.isEmpty(tab);
        checkbox.setAttribute('aria-label', `${t('workbench.select')} ${tab.title}`);
        checkbox.onchange = () => { checkbox.checked ? this.selected.add(tab.id) : this.selected.delete(tab.id); this.registry.changed(); };
        const label = this.button(tab.title, () => this.run(this.activateOpened(tab.id))); label.title = tab.id;
        decorateResourceButton(label, tab.icon ?? fileTypeIcon(tab.title), tab.title); label.className = 'workbench-tabs__opened-label'; label.title = tab.id;
        this.openedLabel(label, {...tab, scope: this.actions.navigation});
        label.setAttribute('aria-current', String(this.isCurrent(tab.id)));
        const pin = decorateButton(this.button(t(tab.pinned ? 'workbench.unpin' : 'workbench.pin'), () => this.pin(tab.id)), FILE_ICONS.pin, t(tab.pinned ? 'workbench.unpin' : 'workbench.pin'), true);
        pin.className = 'workbench-tabs__opened-pin'; pin.setAttribute('aria-pressed', String(tab.pinned));
        row.append(checkbox);
        row.append(label, pin);
        if (!this.isEmpty(tab)) row.append(this.openedMaximizeButton(() => this.maximizeOpened(tab.id)));
        if (this.canCloseTab(tab)) row.append(
            decorateButton(this.button(t('workbench.close'), () => this.run(this.close(tab.id))), FILE_BROWSER_ICONS.close, t('workbench.close'), true));
        return row;
    }
    private openedMaximizeButton(action: () => Promise<void>): HTMLButtonElement {
        const label = t('workbench.maximize');
        return decorateButton(this.button(label, () => this.run(this.runOpenedMaximize(action)), 'workbench-tabs__opened-maximize'),
            FILE_BROWSER_ICONS.maximize, label, true);
    }
    private async runOpenedMaximize(action: () => Promise<void>): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        try { await action(); }
        catch (error) {
            navigationLog.warn('window.maximize', {operationId, stage: 'activate', result: 'failure',
                code: String((error as {code?: string})?.code ?? 'WINDOW_NAVIGATION_FAILED'), durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private async maximizeOpened(id: string): Promise<void> {
        await this.activateOpened(id, this.isCurrent(id));
        if (this.disposing || !this.isCurrent(id)) return;
        this.setMaximized(true);
    }
    private openedLabel(label: HTMLButtonElement, tab: Pick<PinnedWindow, 'title' | 'scope' | 'context' | 'location'> & WindowTimes): void {
        const text = label.lastElementChild!; text.className = 'workbench-tabs__opened-text';
        const title = document.createElement('span'); title.textContent = formatDisplayLabel(tab.title); title.title = tab.title; text.replaceChildren(title);
        label.title = tab.title; label.setAttribute('aria-label', tab.title);
        const context = [tab.scope, tab.context, tab.location].filter(Boolean).join(' · ');
        if (context) {
            const location = document.createElement('small'); location.textContent = context; text.append(location);
            label.title = `${tab.title} — ${context}`; label.setAttribute('aria-label', `${tab.title} — ${context}`);
        }
        appendWindowTimes(text, readWindowTimes(tab));
    }
    private isOpening(): boolean { return this.opening > 0 || !!this.current && this.candidates.has(this.current); }
    private syncViewState(): void {
        this.container.dataset.workbenchView = this.isOpening() ? 'opening' : this.current && !this.isEmpty(this.current) ? 'active' : 'empty';
    }
    private async reopen(): Promise<void> {
        const tab = this.closed.pop(); if (!tab) return;
        await this.requestActivate(tab.id); this.keep(tab.id);
    }
    private keydown(event: KeyboardEvent): void {
        if (event.key === 'Escape' && !event.defaultPrevented && this.container.dataset.maximized === 'true') {
            this.restoreMaximized();
            return;
        }
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.key === 'Tab') {
            event.preventDefault();
            this.run(this.registry.cycle(event.shiftKey ? -1 : 1));
        } else if (event.shiftKey && event.key.toLowerCase() === 't') {
            event.preventDefault(); this.run(this.registry.reopen());
        }
    }
    async destroy(): Promise<void> {
        if (this.descriptionFrame !== undefined) cancelAnimationFrame(this.descriptionFrame);
        this.sidebarObserver?.disconnect(); this.barWindows.destroy();
        this.closeOpenedDialog?.();
        this.disposing = true; this.setMaximized(false); this.tabViewport.destroy();
        this.unregisterWindows?.(); this.unregisterWindows = undefined;
        for (const tab of this.values()) await this.close(tab.id, false);
        for (const view of this.windowButtons) view.destroy(); this.windowButtons.clear(); this.windowSubscribers.clear();
        for (const view of this.navigationViews) view.destroy(); this.navigationViews.clear();
        for (const view of this.titleBars.values()) view.destroy(); this.titleBars.clear();
        this.maximizedTitleBar.destroy();
        this.pages.destroy(); this.abort.abort(); this.openedDrawer.destroy(); this.standalone.destroy(); this.navigation.remove(); this.barRow.remove(); this.body.remove(); this.opened.remove(); this.container.classList.remove('workbench-tabs');
        delete this.container.dataset.workbenchView;
        delete this.container.dataset.workbenchActivation;
        delete this.container.dataset.sidebarVisible;
    }
}
