import {t} from '@nestos/common';
import {windowTimeFields, type WindowTimes} from '@nestos/workbench';

export {compareWindows, readWindowTimes, windowTimeFields, type WindowTimeField} from '@nestos/workbench';

const dateTime = new Intl.DateTimeFormat(undefined, {dateStyle: 'short', timeStyle: 'medium'});

export function appendWindowTimes(text: Element, window: WindowTimes): void {
    for (const field of windowTimeFields) {
        const value = window[field];
        const line = document.createElement('small');
        const time = document.createElement('time');
        if (value !== undefined) {
            const date = new Date(value);
            time.dateTime = date.toISOString();
            time.textContent = dateTime.format(date);
        } else time.textContent = '—';
        line.append(t(`workbench.${field}`), ' · ', time);
        text.append(line);
    }
}
