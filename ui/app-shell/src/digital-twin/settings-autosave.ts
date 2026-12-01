import type { DigitalTwinService } from '@nestos/app-contracts/services';
import { FSError } from '@nestos/vfs-core';
import {formBaseline} from '@nestos/ui-common';

type Patch = Parameters<DigitalTwinService['configure']>[0];
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
interface DraftField {name: keyof Patch; value: string; checked?: boolean;}
export interface TwinSettingsDraft {patch: Patch; fields: DraftField[];}
export type SaveState = 'idle' | 'pending' | 'saving' | 'saved' | 'failed' | 'restored';

/** Serialize field patches; newer edits stay queued while a previous write is in flight. */
export class TwinSettingsAutosave {
    private edits: Patch = {};
    private readonly markSaved = new Map<keyof Patch, () => void>();
    private timer?: ReturnType<typeof setTimeout>;
    private saving?: Promise<void>;
    private restored = false;
    state: SaveState = 'idle';
    error = '';
    constructor(private readonly service: DigitalTwinService, private readonly changed: () => void) {}
    get pending(): boolean { return Boolean(this.saving) || Object.keys(this.edits).length > 0; }
    get busy(): boolean { return Boolean(this.saving); }
    suspend(): void { clearTimeout(this.timer); }
    discardRestored(): boolean {
        if (!this.restored) return false;
        this.restored = false; this.edits = {}; this.markSaved.clear(); this.update('idle');
        return true;
    }
    edit(control: Control, immediate: boolean): void {
        const name = control.name as keyof Patch;
        const value = control instanceof HTMLInputElement && control.type === 'checkbox' ? control.checked
            : name === 'monthlyTokenLimit' ? (control.value.trim() ? Number(control.value) : null)
            : name === 'tokenLimit' ? (control.value.trim() ? Number(control.value) : NaN)
            : ['userAliases', 'globalExclude'].includes(name) ? control.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : control.value.trim();
        Object.assign(this.edits, { [name]: value });
        this.markSaved.set(name, formBaseline(control));
        if (this.restored) return;
        this.update('pending'); clearTimeout(this.timer);
        if (immediate) void this.flush();
        else this.timer = setTimeout(() => { void this.flush(); }, 450);
    }
    async flush(confirmRestore = false): Promise<void> {
        if (this.restored && !confirmRestore) return;
        this.restored = false;
        clearTimeout(this.timer);
        if (this.saving) { await this.saving; return; }
        if (!Object.keys(this.edits).length) return;
        this.saving = this.drain().finally(() => { this.saving = undefined; });
        await this.saving;
    }
    capture(form: HTMLFormElement): TwinSettingsDraft {
        const fields = (Object.keys(this.edits) as Array<keyof Patch>).map(name => {
            const control = form.elements.namedItem(name) as Control;
            return {name, value: control.value, checked: control instanceof HTMLInputElement && control.type === 'checkbox' ? control.checked : undefined};
        });
        return {patch: {...this.edits}, fields};
    }
    restore(form: HTMLFormElement | null, draft: TwinSettingsDraft, mismatch: () => Error): void {
        const controls = draft.fields.map(({name}) => form?.elements.namedItem(name) as Control | undefined);
        if (controls.some((control, index) => !control || control instanceof HTMLSelectElement
            && ![...control.options].some(option => option.value === draft.fields[index].value))) throw mismatch();
        draft.fields.forEach(({name, value, checked}, index) => {
            const control = controls[index]!;
            control.value = value;
            if (control instanceof HTMLInputElement && checked !== undefined) control.checked = checked;
            this.markSaved.set(name, formBaseline(control));
        });
        this.edits = {...draft.patch}; this.restored = true; this.update('restored');
    }
    private async drain(): Promise<void> {
        while (Object.keys(this.edits).length) {
            const patch = { ...this.edits }, saved = new Map(this.markSaved); this.update('saving');
            try { await this.save(patch); }
            catch (error) { this.update('failed', error instanceof Error ? error.message : String(error)); return; }
            for (const key of Object.keys(patch) as Array<keyof Patch>) {
                saved.get(key)?.();
                if (this.markSaved.get(key) === saved.get(key)) {
                    delete this.edits[key]; this.markSaved.delete(key);
                }
            }
        }
        this.update('saved');
    }
    private async save(patch: Patch): Promise<void> {
        for (let attempt = 0; ; attempt++) {
            try {
                const settings = await this.service.getSettings();
                await this.service.configure(patch, settings.revision); return;
            }
            catch (error) {
                const conflict = error instanceof FSError && error.code === 'ECONFLICT'
                    || error instanceof Error && /Twin (revision|condition revision) conflict/.test(error.message);
                if (attempt >= 2 || !conflict) throw error;
                await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt));
            }
        }
    }
    private update(state: SaveState, error = ''): void { this.state = state; this.error = error; this.changed(); }
}
