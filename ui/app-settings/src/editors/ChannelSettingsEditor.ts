import {BaseSettingsEditor} from '@nestos/ui-common-adapter';
import './channel-settings.css';

export class ChannelSettingsEditor extends BaseSettingsEditor<string> {
    async render() {
        const frame = document.createElement('iframe');
        frame.className = 'settings-channel__frame';
        frame.title = '消息通道';
        frame.src = this.service;
        this.container.replaceChildren(frame);
    }
}
