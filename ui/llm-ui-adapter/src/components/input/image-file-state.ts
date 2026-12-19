import {randomUUID} from '@nestos/common';
import {DEFAULT_IMAGE_SPEC, validateSpec} from '@nestos/image-parser/processing';
import {cacheImageFileState, knownImageFileState, type ImageFileState} from './image-file-cache';

export function imageFileState(file: File): ImageFileState {
    let state = knownImageFileState(file);
    if (!state) {state = {id: randomUUID(), revision: 0, original: file, spec: DEFAULT_IMAGE_SPEC}; cacheImageFileState(file, state);}
    return state;
}
export function setImageFileState(file: File, state: ImageFileState): void {
    cacheImageFileState(file, {...state, spec: validateSpec(state.spec)});
}
