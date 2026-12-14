import {studyDefaultsKey,frontMatterKey,studyMetadata,type FrontMatter,type MDxPlugin,type PluginContext} from '@nestos/mdxeditor';
import {studyFolder} from './study-defaults';
import {pathUtils,type IFileSystem} from '@nestos/vfs-core';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {studyIndex} from './study-index';

/** Register authored study documents and rendered cards against the persisted source. */
export class StudyTrackingPlugin implements MDxPlugin {
    readonly name = 'host:study-tracking';
    private stops: Array<() => void> = [];
    private release?: () => void;
    private path?: string;
    private root?: HTMLElement;
    constructor(private readonly fs: IFileSystem) {}
    install(context: PluginContext): void {
        let declared=false;
        context.provide(studyDefaultsKey,async(path:string)=>(await studyFolder(this.fs,pathUtils.dirname(path))).effective);
        this.stops.push(context.on('beforeParse',({options}:{options:{[frontMatterKey]?:FrontMatter}})=>{
            declared=!!studyMetadata(options[frontMatterKey]?.attributes.study);
        }));
        this.stops.push(context.on('domUpdated', ({element}: {element: HTMLElement}) => {
            const path = context.getDocumentPath(); if (!path || !declared && !element.querySelector('[data-cloze-locator],[data-study-card]')) return;
            this.root = element;
            if (this.path !== path) {this.release?.(); this.path = path; this.release = studyIndex(this.fs).acquire(path,
                () => !!this.root?.isConnected && !this.root.closest('[hidden]') && !document.hidden);}
            void studyIndex(this.fs).update(path, true).catch(error => {
                const code = (error as {code?: string})?.code;
                createModuleLogger('study-tracking').warn('study.track', {operationId: randomUUID(), stage: 'register', result: 'failure', code: code && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'CLOZE_TRACK_FAILED'});
            });
        }));
    }
    destroy(): void {this.stops.splice(0).forEach(stop => stop()); this.release?.(); this.release = undefined;}
}
