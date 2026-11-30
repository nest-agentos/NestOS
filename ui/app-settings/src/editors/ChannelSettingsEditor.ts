import {getLocale, t} from '@nestos/common';
import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './channel-settings.css';

export class ChannelSettingsEditor extends BaseSettingsEditor<string> {
    async render() {
        const frame = document.createElement('iframe');
        frame.className = 'settings-channel__frame';
        frame.title = t('settings.pages.channel');
        const url = new URL(this.service, window.location.origin);
        url.searchParams.set('lang', getLocale());
        frame.src = url.href;
        this.container.replaceChildren(frame);
    }
}
