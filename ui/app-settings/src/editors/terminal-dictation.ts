import {CHAT_ICONS, createModuleLogger, getLocale} from '@nestos/common';
import {DictationControl} from '@nestos/llm-ui';
import type {TerminalDictationFactory} from '@nestos/terminal-ui';

const log = createModuleLogger('terminal-dictation');

export const createTerminalDictation: TerminalDictationFactory = (textarea, updateText) => new DictationControl({
    textarea, updateText, locale: getLocale(),
    presentButton: button => {button.innerHTML = CHAT_ICONS.microphone;},
    onDiagnostic: event => {
        if (event.result === 'failure') log.warn('terminal.dictation', event);
        else log.info('terminal.dictation', event);
    },
});
