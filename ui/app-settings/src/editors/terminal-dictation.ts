import {CHAT_ICONS, createModuleLogger, getLocale, randomUUID, t} from '@nestos/common';
import type {TerminalDictationFactory} from '@nestos/terminal-ui';

const log = createModuleLogger('terminal-dictation');

export const createTerminalDictation: TerminalDictationFactory = async (textarea, updateText) => {
    const {DictationControl} = await loadDictation();
    return new DictationControl({
        textarea, updateText, locale: getLocale(),
        presentButton: button => {button.innerHTML = CHAT_ICONS.microphone;},
        onDiagnostic: event => {
            if (event.result === 'failure') log.warn('terminal.dictation', event);
            else log.info('terminal.dictation', event);
        },
    });
};

async function loadDictation() {
    const operationId = randomUUID(), started = performance.now();
    const details = () => ({operationId, stage: 'load', durationMs: Math.round(performance.now() - started)});
    try {
        const module = await import('@nestos/llm-ui/dictation');
        log.info('terminal.dictation', {...details(), result: 'success'});
        return module;
    } catch {
        log.warn('terminal.dictation', {...details(), result: 'failure', code: 'DICTATION_LOAD_FAILED'});
        throw new Error(t('terminal.dictationLoadFailed'));
    }
}
