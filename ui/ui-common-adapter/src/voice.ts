import {CHAT_ICONS, createModuleLogger, getLocale} from '@nestos/common';
import type {DictationDiagnostic} from '@nestos/ui-common/voice';

const log = createModuleLogger('voice');
export function voiceOptions() {
    return {
        locale: getLocale(),
        presentButton(button: HTMLButtonElement) {button.innerHTML = CHAT_ICONS.microphone;},
        onDiagnostic(event: DictationDiagnostic) {
            if (event.result === 'failure') log.warn('voice.operation', event);
            else log.info('voice.operation', event);
        },
    };
}
