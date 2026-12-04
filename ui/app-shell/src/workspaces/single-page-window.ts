import {WorkbenchTabs} from '../workbench/tabs';
import type {WorkbenchWindowBinding} from '../workbench/windows';
import type {ContentTitleBarParts} from '@nestos/ui-common-adapter';

interface SinglePageWindowOptions {
    container: HTMLElement;
    binding: WorkbenchWindowBinding;
    windowId: string;
    title: string;
    icon: string;
    viewId(): string | null;
    release(): Promise<void>;
    closed(): void;
}

/** One persistent window identity for a controller with its own resource navigation. */
export class SinglePageWindow {
    private readonly tabs: WorkbenchTabs<never>;
    private readonly openedHost = document.createElement('div');

    constructor(private readonly options: SinglePageWindowOptions) {
        const {container, binding, windowId, title, viewId, release, closed} = options;
        const activate = () => binding.navigate(viewId() ?? windowId);
        this.tabs = new WorkbenchTabs(container, {
            navigation: title, activate, dispose: release, empty: closed,
            error: error => binding.registry.report(error),
        }, undefined, {...binding, navigate: activate, recoveryResource: () => binding.recoveryResource?.() ? windowId : undefined});
        this.openedHost.hidden = true;
        this.openedHost.append(this.tabs.opened);
        container.append(this.openedHost);
    }

    get content(): HTMLElement { return this.tabs.content; }
    get isClosing(): boolean { return this.tabs.isClosing(this.options.windowId); }
    get isOpen(): boolean { return !!this.tabs.current && !this.isClosing; }

    async open(): Promise<void> {
        const {windowId, title, icon} = this.options;
        const tab = await this.tabs.open(windowId, title, false);
        if (tab.icon !== icon) this.tabs.setIcon(windowId, icon);
    }

    mountWindowList(container: HTMLElement): () => void { return this.tabs.mountWindowList(container, false); }
    mountTitleBar(container: HTMLElement, parts?: ContentTitleBarParts): () => void { return this.tabs.mountTitleBar(container, parts); }
    close(): Promise<void> { return this.tabs.close(this.options.windowId, false); }
    async destroy(): Promise<void> {
        try { await this.tabs.destroy(); }
        finally { this.openedHost.remove(); }
    }
}
