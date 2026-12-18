import {tagAttention} from '@nestos/app-contracts';
import type {SessionMonitorActivity, SessionMonitorPage, SessionMonitorPhase} from '@nestos/app-contracts/services';
import {HARNESS_STATE_ICONS, t} from '@nestos/common';

export type MonitorCardPhase = SessionMonitorPhase | 'loading' | 'error';
export type MonitorFilterGroup = 'attention' | 'running' | 'failed' | 'completed' | 'idle';

const PHASE_PRIORITY: Record<MonitorCardPhase, number> = {
    'waiting-approval': 0,
    'waiting-input': 1,
    blocked: 2,
    waiting: 3,
    running: 4,
    failed: 5,
    error: 6,
    paused: 7,
    completed: 8,
    cancelled: 9,
    idle: 10,
    loading: 11,
};

export function monitorPhaseGroup(phase: MonitorCardPhase): MonitorFilterGroup {
    if (phase === 'completed') return 'completed';
    if (phase === 'loading') return 'idle';
    if (phase === 'error') return 'failed';
    return tagAttention(phase);
}

export function monitorPhasePriority(phase: MonitorCardPhase): number {
    return PHASE_PRIORITY[phase] ?? 10;
}

export function isAttentionPhase(phase: MonitorCardPhase): boolean {
    const group = monitorPhaseGroup(phase);
    return group === 'attention' || group === 'failed';
}

export function isActiveMonitorPhase(phase?: SessionMonitorPhase): boolean {
    return tagAttention(phase) !== 'idle';
}

export function monitorPhaseGlyph(phase: MonitorCardPhase): string {
    if (phase === 'running' || phase === 'loading') return '';
    if (monitorPhaseGroup(phase) === 'attention')
        return HARNESS_STATE_ICONS['waiting-approval'];
    if (phase === 'failed' || phase === 'error') return HARNESS_STATE_ICONS.failed;
    if (phase === 'completed') return HARNESS_STATE_ICONS.completed;
    if (phase === 'cancelled') return HARNESS_STATE_ICONS.cancelled;
    return HARNESS_STATE_ICONS.idle;
}

export function monitorPhaseLabel(
    phase: SessionMonitorPhase,
    pending?: SessionMonitorPage['pending'],
    activity?: SessionMonitorActivity,
): string {
    if (phase === 'running' && activity) return t(`harness.activity.${activity}`);
    const base = t(`workbench.monitor.${phase}`);
    const count = phase === 'waiting-approval' ? pending?.approval
        : phase === 'waiting-input' ? pending?.input
        : phase === 'blocked' ? pending?.blocked : undefined;
    return count && count > 1 ? `${base} (${count})` : base;
}

export function monitorWaitLabel(wait: SessionMonitorPage['wait'], now = Date.now()): string {
    if (!wait) return '';
    if (wait.reason === 'program-unavailable') return t('workbench.monitor.programUnavailable');
    if (wait.reason === 'effect-indeterminate') return t('workbench.monitor.resultUnknown');
    if (!wait.since || wait.since > now) return '';
    const minutes = Math.floor((now - wait.since) / 60000);
    if (!minutes) return t('workbench.monitor.justWaiting');
    return minutes < 60 ? t('workbench.monitor.waitMinutes', {minutes})
        : t('workbench.monitor.waitHours',{hours:Math.floor(minutes/60),minutes:minutes%60});
}
