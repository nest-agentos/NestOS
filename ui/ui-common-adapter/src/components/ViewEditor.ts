import {IEditor, type EditorOptions, type UnifiedSearchResult} from '../interfaces/IEditor';

/** Render-only host defaults. Each view owns its input, save and recovery lifecycle. */
export abstract class ViewEditor<TService> extends IEditor {
    protected constructor(protected container: HTMLElement, protected service: TService, protected options: EditorOptions) {
        super();
    }
    async init(container: HTMLElement): Promise<void> {this.container = container; await this.render();}
    abstract render(): void | Promise<void>;

    getMode(): 'edit' | 'render' {return 'render';}
    async switchToMode(_mode: 'edit' | 'render'): Promise<void> {}
    setTitle(_title: string): void {}
    setDirty(_dirty: boolean): void {}
    setReadOnly(_readOnly: boolean): void {}
    setText(_text: string): void {}

    async getSearchableText(): Promise<string> {return '';}
    async navigateTo(_target: {elementId: string}): Promise<void> {}
    async search(_query: string): Promise<UnifiedSearchResult[]> {return [];}
    gotoMatch(_result: UnifiedSearchResult): void {}
    clearSearch(): void {}
}
