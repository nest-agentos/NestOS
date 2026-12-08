import {createModuleLogger, randomUUID} from '@nestos/common';
import {WindowCoordinator, type PinnedWindowPort, type WindowEntry} from '@nestos/workbench';
import type {WindowMaximizationState} from './window-maximization';

const log = createModuleLogger('workbench-windows');

/** Application-owned window metadata; editor instances remain in their workspace. */
export interface WorkbenchWindow extends WindowEntry {
    selectableForClose: boolean;
    maximize?(): Promise<void>;
    header(): HTMLElement;
    row(): HTMLElement;
}
export interface WorkbenchWindowBinding {
    registry: WorkbenchWindows;
    id: string;
    maximization?: WindowMaximizationState;
    recoveryResource?(): string | undefined;
    isActive(): boolean;
    navigate(id: string): Promise<void>;
    showNavigation?(): Promise<void>;
}

export class WorkbenchWindows extends WindowCoordinator<WorkbenchWindow> {
    constructor(private readonly navigationMount?: (container: HTMLElement, close: () => void) => (() => void) | undefined,
        bookmarks?: PinnedWindowPort) {
        super({bookmarks, operationId: randomUUID, now: () => performance.now(), log: (level, event, fields) => log[level](event, fields)});
    }

    mountNavigation(container: HTMLElement, close: () => void): (() => void) | undefined {
        return this.navigationMount?.(container, close);
    }
}
