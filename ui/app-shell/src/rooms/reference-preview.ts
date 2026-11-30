import {t} from '@nestos/common';
import type {RoomReferencePreview} from '@nestos/app-contracts/services';
import type {MountedToolbar, ToolbarContext} from '@nestos/llm-ui';
import {button, element} from './controls';

export class RoomReferencePicker {
    private confirmed?: {text: string; digest: string};
    private active?: HTMLDialogElement;
    private loading = false;
    private disposed = false;
    private generation = 0;
    constructor(private readonly preview: (text: string) => Promise<RoomReferencePreview>, private readonly error: (error: unknown) => void) {}
    digest(text: string): string | undefined {
        return this.confirmed?.text === text ? this.confirmed.digest : undefined;
    }
    toolbar(host: HTMLElement, {view}: ToolbarContext): MountedToolbar {
        const action = button(t('room.referencesPreview'), () => {void this.open(view.getDraft().text, action);});
        host.append(action);
        return {destroy: () => action.remove()};
    }
    private async open(text: string, origin: HTMLButtonElement): Promise<void> {
        if (this.loading || this.disposed) return;
        this.loading = true;
        const generation = ++this.generation;
        origin.disabled = true;
        try {
            const result = await this.preview(text);
            if (this.disposed || generation !== this.generation) return;
            this.active?.remove();
            this.active = this.dialog(text, result);
            document.body.append(this.active);
            this.active.showModal();
        } catch (error) {if (!this.disposed && generation === this.generation) this.error(error);}
        finally {this.loading = false; origin.disabled = false;}
    }
    private dialog(text: string, preview: RoomReferencePreview): HTMLDialogElement {
        const dialog = element('dialog');
        dialog.className = 'room-reference-preview';
        dialog.setAttribute('aria-label', t('room.referencesPreview'));
        dialog.append(element('h2', t('room.referencesPreview')));
        for (const item of preview.items) {
            const section = element('section');
            section.append(element('h3', item.title), element('pre', item.markdown));
            if (item.truncated) section.append(element('p', t('room.referenceClipped')));
            dialog.append(section);
        }
        if (!preview.items.length) dialog.append(element('p', t('room.noReferences')));
        dialog.append(button(t('room.cancel'), () => dialog.close()),
            button(t('room.confirmReferences'), () => {this.confirmed = {text, digest: preview.digest}; dialog.close();}));
        dialog.onclose = () => {if (this.active === dialog) this.active = undefined; dialog.remove();};
        return dialog;
    }
    hide(): void {
        ++this.generation;
        this.active?.close();
    }
    destroy(): void {
        this.disposed = true;
        this.active?.remove();
    }
}
