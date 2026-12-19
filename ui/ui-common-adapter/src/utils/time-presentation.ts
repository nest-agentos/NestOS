import {getLocale} from '@nestos/common';
import {setTimePresentation as presentTime} from '@nestos/ui-common/navigation';

export function setTimePresentation(element: HTMLTimeElement, value: number | null | undefined, fallback: string): void {
    presentTime(element, value, fallback, getLocale());
}
