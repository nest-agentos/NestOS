const observers = new WeakMap<HTMLElement, ReturnType<typeof createObserver>>();

/** Workspace switches can hide the whole window without changing its current tab. */
export function notifyPanelVisibility(host?: HTMLElement): void {
    if (host) observers.get(host)?.sync();
}

export function panelVisible(host: HTMLElement, active?: () => boolean): boolean {
    return !document.hidden && !host.hidden && !host.inert && (active?.() ?? true)
        && !host.closest('.mm-layout[data-workspace-opening]');
}

/** The confirmation dock, blackboard, progress and workflow cards share one observer per tab. */
export function observePanelVisibility(host: HTMLElement, sync: () => void): () => void {
    const observer = observers.get(host) ?? createObserver(host);
    observer.listeners.add(sync);
    return () => {
        if (observer.listeners.delete(sync) && !observer.listeners.size) observer.close();
    };
}

function createObserver(host: HTMLElement) {
    const listeners = new Set<() => void>();
    const sync = () => {for (const run of [...listeners]) run();};
    const observer = new MutationObserver(sync);
    observer.observe(host, {attributes: true, attributeFilter: ['hidden', 'inert']});
    // Navigation releases this marker after the editor-ready callback, even on a warm module cache.
    const layout = host.closest('.mm-layout');
    if (layout) observer.observe(layout, {attributes: true, attributeFilter: ['data-workspace-opening']});
    document.addEventListener('visibilitychange', sync);
    const close = () => {
        observer.disconnect();
        document.removeEventListener('visibilitychange', sync);
        observers.delete(host);
    };
    const entry = {sync, listeners, close};
    observers.set(host, entry);
    return entry;
}
