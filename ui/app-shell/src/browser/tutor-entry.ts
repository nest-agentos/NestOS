import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {StudyHost} from '@nestos/mdxeditor';
import type {TutorHost} from './tutor-session';

type Bind = NonNullable<StudyHost['bindExplanation']>;
const log = createModuleLogger('question-tutor');

/** Keep trust scoped to one app instance and skip cards retired while the module was loading. */
export function tutorEntry(backend: ApplicationBackend, host: TutorHost): Bind {
    let bind: Bind | undefined;
    return (root, card, store, signal, assets) => {
        if (!card.block || signal.aborted) return;
        if (bind) return bind(root, card, store, signal, assets);
        const started = performance.now(), operationId = randomUUID();
        void import('./question-tutor').then(({questionTutor}) => {
            if (signal.aborted) return;
            bind ??= questionTutor(backend, host);
            bind(root, card, store, signal, assets);
        }).catch(error => {
            if (signal.aborted) return;
            const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(error.code) ? error.code : 'TUTOR_LOAD_FAILED';
            log.warn('tutor', {operationId, stage: 'load', result: 'failure', code, durationMs: performance.now() - started});
            const status = document.createElement('p');
            status.setAttribute('role', 'alert');
            status.textContent = t('tutor.failed') + ' · ' + code;
            root.append(status);
        });
    };
}
