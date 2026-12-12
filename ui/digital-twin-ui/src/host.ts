import type {DigitalTwinService, ToolPackageInfo} from '@nestos/app-contracts/services';
import type {BrowserAction, VFSPresentationOptions} from '@nestos/vfs-ui';

export type ScannerTarget = Awaited<ReturnType<DigitalTwinService['scannerTargets']>>[number];
export type SourceConnections = Awaited<ReturnType<DigitalTwinService['listSourceConnections']>>;

/** The shell owns navigation policy and shared tool-package presentation. */
export interface TwinWorkbenchHost {
    presentation: VFSPresentationOptions;
    pageShortcut(resource: (path: string) => string): BrowserAction;
    addScannerShortcut(scanner: {title: string; context: string; workspaceId: string; scannerId: string}): void;
    sourceConnectionSettings(snapshot: SourceConnections): string;
    importConnection(control: HTMLInputElement): Promise<void>;
    runningVersions(item: ToolPackageInfo): string;
}
