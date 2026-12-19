import {isImageResizePolicy, type ImageResizePolicy} from '@nestos/kernel-adapters/contracts';

/** Resolve text preferences without opening an image processing session. */
export function resolveChatImageResize(override?: ImageResizePolicy, agent?: ImageResizePolicy): ImageResizePolicy {
    const policy = override ?? agent ?? {mode: 'max-edge', maxEdge: 1600};
    if (!isImageResizePolicy(policy)) throw Object.assign(new Error('invalid-policy'), {code: 'invalid-policy'});
    return policy.mode === 'original' ? {mode: 'original'} : {mode: 'max-edge', maxEdge: policy.maxEdge};
}
