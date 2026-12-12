import { DigitalTwinService as TwinService } from '@nestos/digital-twin';
import type { MailCollection } from '../mail/collection';
import { acquireCollectionFiles } from './collection-files';

/** Bind the application's tool and mail adapters only after the scanner has authorized its destination. */
export class DigitalTwinService extends TwinService {
    collectionFiles(sessionId: string, mailCollection?: MailCollection) {
        return this.bindCollectionFiles(sessionId, ({fs, executor, authorize, projectRoot, restoreOperationId}) =>
            acquireCollectionFiles(fs, sessionId, executor, authorize, projectRoot,
                projectRoot ? undefined : mailCollection, restoreOperationId));
    }
}
