import type {FileSystemSourceOwner, OperationOptions} from '@nestos/vfs-core';
import type {ProjectRemoteMount} from './remote-mounts';

/** Host-injected access to a Cells project assigned to the runtime owner. */
export interface ManagedCellsAccess {
    authorize(mount: ProjectRemoteMount): Promise<void>;
    open(mount: ProjectRemoteMount, revalidate: () => Promise<void>, options?: OperationOptions): Promise<FileSystemSourceOwner>;
}
