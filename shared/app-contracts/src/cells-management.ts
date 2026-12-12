export const CELLS_MANAGEMENT_ENDPOINT = '/api/user-permissions/cells-management';
export type CellAction = 'start-host' | 'enable' | 'disable' | 'start' | 'stop' | 'upgrade' | 'resources' | 'layout' | 'directory';
export interface CellExport {hostPath: string; guestPath: string; readOnly: boolean}
export interface CellSubdirectory {path: string; readOnly: boolean}
export interface ManagedCell {
    id: string; revision: string; service: string; profile: string;
    enabled: boolean; state: string; supervisor: string; mode: 'resident' | 'on-demand';
    vcpus: number | null; memoryMiB: number | null; maxVcpus: number; maxMemoryMiB: number;
    directories: string[]; exports: CellExport[]; layouts: Record<string, CellExport[]>;
    managedRoots?: string[];
    upgrades: string[]; configurable: boolean; lastOperation?: CellReceipt;
}
export type ManagedCellRow = ManagedCell | {id: string; code: string; targets?: string[]; revision?: string};
export type CellCommand = {id: string; operationId: string; revision: string} & (
    {action: 'start-host' | 'enable' | 'disable' | 'start' | 'stop'} |
    {action: 'layout'; layout: string} | {action: 'upgrade'; upgrade: string} |
    {action: 'resources'; vcpus: number; memoryMiB: number} |
    {action: 'directory'; clear: true} |
    {action: 'directory'; hostPath: string; guestPath: string; readOnly: boolean; subdirectories?: CellSubdirectory[]});
export interface CellReceipt {
    operationId: string; id: string; action: CellAction;
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown'; code: string; durationMs?: number;
}
export interface CellsManagement {
    list(signal: AbortSignal): Promise<ManagedCellRow[]>;
    change(command: CellCommand, signal: AbortSignal): Promise<CellReceipt>;
    receipt(operationId: string, signal: AbortSignal): Promise<CellReceipt>;
}
