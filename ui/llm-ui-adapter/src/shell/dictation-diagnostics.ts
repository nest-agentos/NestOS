import {createModuleLogger} from '@nestos/common';
import type {DictationDiagnostic} from '@nestos/ui-common';

const log = createModuleLogger('chat-dictation');

export function diagnoseDictation(event: DictationDiagnostic): void {
    if (event.result === 'failure') log.warn('chat.dictation', event);
    else log.info('chat.dictation', event);
}
