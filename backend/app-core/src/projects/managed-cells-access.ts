import type {ProjectClient} from '@nestos/cells-driver';
import type {FileSystemSourceOwner, OperationOptions} from '@nestos/vfs-core';
import type {ProjectRemoteMount} from './remote-mounts';

/** Host-injected access to a Cells project assigned to the runtime owner. */
export interface ManagedCellsAccess {
    /** Project data policy applies to both managed grants and legacy connections. */
    allowsServer?(serverId: string): boolean;
    projects?(mount: ProjectRemoteMount, revalidate: () => Promise<void>): Promise<ProjectClient>;
    authorize(mount: ProjectRemoteMount): Promise<void>;
    open(mount: ProjectRemoteMount, revalidate: () => Promise<void>, options?: OperationOptions): Promise<FileSystemSourceOwner>;
}
