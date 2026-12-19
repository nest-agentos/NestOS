import {navigationItem} from '@nestos/ui-common/navigation';
import {ACTION_ICONS, escapeHTML, t} from '@nestos/common';
import './assistant-menu.css';

export function updateUnread(buttons: HTMLButtonElement[], count?: number): void {
    const description = count === undefined ? t('assistant.eventsUnavailable') : t('assistant.unreadNotificationCount', {count});
    for (const button of buttons) {
        button.querySelector('[data-assistant-count]')!.textContent = count === undefined ? '?' : count > 99 ? '99+' : String(count);
        button.classList.toggle('assistant-launcher--attention', (count ?? 0) > 0);
        button.title = [button.dataset.brandLabel, description].filter(Boolean).join(' · ');
        button.setAttribute('aria-label', button.title);
    }
}

function launcher(mobile: boolean, open: (button: HTMLButtonElement) => void, signal: AbortSignal) {
    const button = document.createElement('button'), label = escapeHTML(t('assistant.nav'));
    button.type = 'button';
    button.className = 'assistant-launcher' + (mobile ? ' app-nav-btn' : '');
    if (mobile) navigationItem(button);
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = `<span class="assistant-launcher__icon">${ACTION_ICONS.assistant || label}<span class="assistant-launcher__count" data-assistant-count>…</span></span><span class="assistant-launcher__label">${label}</span>`;
    button.addEventListener('click', () => open(button), {signal});
    return button;
}

export function mountLaunchers(open: (button: HTMLButtonElement) => void, signal: AbortSignal) {
    const buttons: HTMLButtonElement[] = [];
    const brand = document.querySelector<HTMLElement>('.app-sidebar__brand');
    const previous = [...brand?.childNodes ?? []];
    if (brand) {
        const button = launcher(false, open, signal);
        button.dataset.brandLabel = brand.getAttribute('aria-label') || brand.textContent?.trim() || 'NestOS';
        const count = button.querySelector<HTMLElement>('[data-assistant-count]')!;
        count.hidden = true;
        button.replaceChildren(...previous, count); brand.replaceChildren(button); buttons.push(button);
    }
    const list = document.querySelector('.app-sidebar .main-nav-list'), item = document.createElement('li');
    if (list) {
        const button = launcher(true, open, signal);
        item.className = 'app-nav-item--assistant'; item.append(button); list.prepend(item); buttons.push(button);
    }
    return {buttons, release() {item.remove(); brand?.replaceChildren(...previous);}};
}
