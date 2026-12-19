import type {ImageSpec} from '@nestos/image-parser/processing';

export interface ImageFileState {id: string; revision: number; original: File; spec: ImageSpec; resizeKey?: string}
const states = new WeakMap<File, ImageFileState>();

export function knownImageFileState(file: File): ImageFileState | undefined {return states.get(file);}
/** Only cache validated metadata from the draft codec or the active image editor. */
export function cacheImageFileState(file: File, state: ImageFileState): void {states.set(file, state);}
