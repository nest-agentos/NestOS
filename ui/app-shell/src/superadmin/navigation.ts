import type {SuperadminChangeEvent, SuperadminOverview, SuperadminPort} from '@nestos/app-contracts/superadmin';

type ChangeListener = Parameters<SuperadminPort['onChange']>[0];

export function setSuperadminNavigationVisible(document: Document, visible: boolean): void {
    document.querySelectorAll<HTMLElement>('[data-superadmin-nav]').forEach(node => {node.hidden = !visible;});
}

export class SuperadminNavigation {
    private workspace?: ChangeListener;
    private unsubscribe?: () => void;
    private canView?: boolean;
    private revision = 0;
    private closed = false;

    constructor(private readonly document: Document, private readonly port: SuperadminPort,
        private readonly visibilityChanged?: (visible: boolean) => void) {}

    observe(listener: ChangeListener, after?: SuperadminOverview['eventCursor']): () => void {
        this.workspace = listener;
        if (this.unsubscribe && after) listener({kind: 'refresh', revision: after.sequence});
        this.ensureObservation(after);
        return () => {if (this.workspace === listener) this.workspace = undefined;};
    }

    setCanView(value: boolean): void {
        if (this.closed) return;
        this.revision++;
        this.canView = value;
        this.visibilityChanged?.(value);
        setSuperadminNavigationVisible(this.document, value);
    }

    start(): void {
        if (this.closed || this.workspace) return;
        if (this.canView) this.ensureObservation();
        void this.refresh();
    }

    close(): void {
        this.closed = true;
        this.workspace = undefined;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    private ensureObservation(after?: SuperadminOverview['eventCursor']): void {
        if (!this.unsubscribe && !this.closed) this.unsubscribe = this.port.onChange(event => this.changed(event), after);
    }

    private changed(event: SuperadminChangeEvent): void {
        if (this.workspace) this.workspace(event);
        else if (event.kind === 'permissions' || event.kind === 'refresh') void this.refresh();
    }

    private async refresh(): Promise<void> {
        const request = ++this.revision;
        try {
            const capabilities = await this.port.capabilities();
            if (request !== this.revision || this.closed) return;
            this.setCanView(capabilities.canView);
            if (capabilities.canView) this.ensureObservation();
        } catch { /* The workbench reports an authorized read failure when opened. */ }
    }
}
