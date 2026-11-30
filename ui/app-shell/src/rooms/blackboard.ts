import {t} from '@nestos/common';
import type {RoomArtifact} from '@nestos/app-contracts/services';
import {button, element, field, input, textarea} from './controls';

export class Blackboard {
    readonly element = element('section');
    private readonly list = element('div');
    private readonly editor = element('div');
    private snapshot = '';
    constructor(private readonly save: (revision: number, name: string, content: string) => Promise<boolean>) {
        this.element.className = 'room__blackboard';
        this.element.append(element('h2', t('room.artifacts')), this.list, this.editor);
    }
    update(items: RoomArtifact[], revision: number): void {
        const next = JSON.stringify(items);
        if (next === this.snapshot) {
            this.revision = revision;
            return;
        }
        this.snapshot = next;
        this.revision = revision;
        this.list.replaceChildren(...items.map(item => this.item(item)), button(t('room.newArtifact'), () => this.edit()));
    }
    private revision = 0;
    private item(item: RoomArtifact): HTMLElement {
        const row = element('details');
        row.append(element('summary', item.name), element('pre', item.content),
            button(t('room.editArtifact'), () => this.edit(item)));
        return row;
    }
    private edit(item?: RoomArtifact): void {
        const revision = this.revision;
        const form = element('form'), name = input(item?.name), content = textarea(item?.content);
        form.className = 'room__form'; name.required = true; name.readOnly = !!item;
        const submit = element('button', t('room.save'));
        form.append(field(t('room.artifactName'), name), field(t('room.artifactContent'), content), submit,
            button(t('room.cancel'), () => this.editor.replaceChildren()));
        form.onsubmit = event => {
            event.preventDefault(); submit.disabled = true;
            void this.save(revision, name.value, content.value).then(ok => {
                if (ok) form.remove();
            }).finally(() => {submit.disabled = false;});
        };
        this.editor.replaceChildren(form); (item ? content : name).focus();
    }
}
