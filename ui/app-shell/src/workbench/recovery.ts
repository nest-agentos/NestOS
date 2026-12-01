import {captureEditor as capture, restoreEditor as restore, type EditorRecoveryState} from '@nestos/workbench-ui';
import {t} from '@nestos/common';
import type {IEditor} from '@nestos/ui-common-adapter';
import type {MaximizedWindow} from './window-maximization';

export interface RecoveryParticipant {
    captureRecovery?(): unknown;
    restoreRecovery?(snapshot: unknown): void;
    suspendForRecovery?(): void;
    assertRecovery?(): void;
}
export interface AppRecoveryState {
    workspaces: Map<string, unknown>;
    openedQuery?: string;
    maximizedWindow?: MaximizedWindow | null;
    presentation?: {workspaceId: string; mobileView?: string; navigationScope?: string};
}
export type {EditorRecoveryState} from '@nestos/workbench-ui';

export function captureEditor(editor: IEditor, panel: HTMLElement): EditorRecoveryState {
    return capture(editor, panel, t('httpApp.recoveryUnsupported'));
}

export function restoreEditor(editor: IEditor, panel: HTMLElement, state: EditorRecoveryState): void {
    restore(editor, panel, state, t('httpApp.recoveryUnsupported'));
}
