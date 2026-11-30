import {createModuleLogger, randomUUID} from '@nestos/common';

const log = createModuleLogger('window-navigation');

export interface MaximizedWindow {
    readonly workspace: string;
    readonly resource: string;
}

/** Only the window on the current browser tab can be maximized. */
export class WindowMaximizationState {
    private readonly key: string;
    private value: MaximizedWindow | null;

    constructor(owner: string, recovered?: MaximizedWindow | null) {
        this.key = 'mindos.window-maximization.v1:' + owner;
        this.value = recovered === undefined ? this.read() : recovered;
    }

    get current(): MaximizedWindow | null { return this.value; }

    remember(workspace: string, resource: string): void {
        if (this.value?.workspace === workspace && this.value.resource === resource) return;
        this.write({workspace, resource});
    }

    forget(workspace: string, resource: string): void {
        if (this.value?.workspace === workspace && this.value.resource === resource) this.write(null);
    }

    private read(): MaximizedWindow | null {
        const started = performance.now();
        try {
            const raw = sessionStorage.getItem(this.key);
            if (raw === null) return null;
            const value = JSON.parse(raw);
            if (typeof value?.workspace === 'string' && typeof value.resource === 'string') return value;
            reportFailure('read', 'INVALID_WINDOW_STATE', started);
        } catch (error) {
            reportFailure('read', error instanceof SyntaxError ? 'INVALID_WINDOW_STATE' : 'WINDOW_STORAGE_UNAVAILABLE', started);
        }
        return null;
    }

    private write(value: MaximizedWindow | null): void {
        this.value = value;
        const started = performance.now();
        try {
            if (value) sessionStorage.setItem(this.key, JSON.stringify(value));
            else sessionStorage.removeItem(this.key);
        } catch (error) {
            reportFailure('write', error instanceof DOMException && error.name === 'QuotaExceededError'
                ? 'WINDOW_STORAGE_QUOTA' : 'WINDOW_STORAGE_UNAVAILABLE', started);
        }
    }
}

function reportFailure(stage: 'read' | 'write', code: string, started: number): void {
    log.warn('window.maximize.storage', {operationId: randomUUID(), stage, code,
        result: 'failure', durationMs: Math.round(performance.now() - started)});
}
