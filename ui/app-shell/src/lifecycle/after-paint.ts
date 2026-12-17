/** Yield one paint before attaching a resumable feed. The caller owns the captured baseline. */
export function afterPaint(run: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {timer = setTimeout(run, 0);});
    return () => {cancelAnimationFrame(frame); clearTimeout(timer);};
}
