/** Project the active screen onto the shell without relying on CSS relational selectors. */
export function installMobileShellState(): () => void {
    const body = document.body, previous = body.dataset.mobileNavigation;
    const abort = new AbortController();
    const sync = () => {
        if (abort.signal.aborted) return;
        const workspace = body.querySelector('.workspace-view.active');
        const layout = workspace?.querySelector<HTMLElement>('.mm-layout');
        const immersive = layout?.dataset.mobileView === 'detail' && ['embedded', 'pending'].includes(layout.dataset.mobileHeader ?? '');
        const composer = focusedComposer() ?? pressedComposer();
        const composing = composer && workspace?.contains(composer) && !composer.closest('[hidden]');
        const state = immersive ? 'immersive' : composing ? 'composing' : 'standard';
        if (body.dataset.mobileNavigation !== state) body.dataset.mobileNavigation = state;
    };
    const pressedComposer = keepComposerPosition(sync, abort.signal);
    const observer = new MutationObserver(sync);
    observer.observe(body, {subtree: true, childList: true, attributes: true,
        attributeFilter: ['class', 'hidden', 'data-mobile-view', 'data-mobile-header', 'data-editor-composing']});
    document.addEventListener('focusin', sync, {signal: abort.signal});
    document.addEventListener('focusout', () => queueMicrotask(sync), {signal: abort.signal});
    sync();
    return () => {
        abort.abort(); observer.disconnect();
        if (previous === undefined) delete body.dataset.mobileNavigation; else body.dataset.mobileNavigation = previous;
    };
}

function focusedComposer(): Element | undefined {
    return document.activeElement?.closest('[data-editor-composing="true"]') ?? undefined;
}

/** Keep the tapped control in place until click, even if releasing the pointer blurs the textarea. */
function keepComposerPosition(sync: () => void, signal: AbortSignal): () => Element | undefined {
    let pressed: {composer: Element; id: number} | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {clearTimeout(timer); pressed = undefined; sync();};
    const deferRelease = (delay: number) => {clearTimeout(timer); timer = setTimeout(release, delay);};
    const options = {signal, capture: true};
    document.addEventListener('pointerdown', event => {
        const composer = focusedComposer();
        if (composer && event.target instanceof Node && composer.contains(event.target)) {
            clearTimeout(timer);
            pressed = {composer, id: event.pointerId};
        } else if (pressed) release();
    }, options);
    document.addEventListener('pointerup', event => {if (pressed && pressed.id === event.pointerId) deferRelease(500);}, options);
    document.addEventListener('click', () => {if (pressed) deferRelease(0);}, options);
    document.addEventListener('pointercancel', event => {if (pressed?.id === event.pointerId) release();}, options);
    signal.addEventListener('abort', release, {once: true});
    return () => pressed?.composer;
}
