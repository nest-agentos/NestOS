import type {SessionMonitorActivity, SessionMonitorPage, SessionMonitorPhase} from '@nestos/app-contracts/services';
import {HARNESS_STATE_ICONS, t} from '@nestos/common';

export type MonitorCardPhase = SessionMonitorPhase | 'loading' | 'error';
export type MonitorFilterGroup = 'attention' | 'running' | 'failed' | 'completed' | 'idle';

const PHASE_GROUPS: Record<MonitorCardPhase, MonitorFilterGroup> = {
    'waiting-approval': 'attention',
    'waiting-input': 'attention',
    blocked: 'attention',
    waiting: 'attention',
    running: 'running',
    failed: 'failed',
    error: 'failed',
    completed: 'completed',
    paused: 'idle',
    cancelled: 'idle',
    idle: 'idle',
    loading: 'idle',
};

const PHASE_PRIORITY: Record<MonitorCardPhase, number> = {
    'waiting-approval': 0,
    'waiting-input': 1,
    blocked: 2,
    waiting: 3,
    failed: 4,
    error: 5,
    running: 6,
    paused: 7,
    completed: 8,
    cancelled: 9,
    idle: 10,
    loading: 11,
};

export function monitorPhaseGroup(phase: MonitorCardPhase): MonitorFilterGroup {
    return PHASE_GROUPS[phase] ?? 'idle';
}

export function monitorPhasePriority(phase: MonitorCardPhase): number {
    return PHASE_PRIORITY[phase] ?? 10;
}

export function isAttentionPhase(phase: MonitorCardPhase): boolean {
    const group = monitorPhaseGroup(phase);
    return group === 'attention' || group === 'failed';
}

export function isActiveMonitorPhase(phase?: SessionMonitorPhase): boolean {
    if (!phase) return false;
    const group = monitorPhaseGroup(phase);
    return group === 'attention' || group === 'running' || group === 'failed';
}

export function monitorPhaseGlyph(phase: MonitorCardPhase): string {
    if (phase === 'running' || phase === 'loading') return '';
    if (phase === 'waiting-approval' || phase === 'waiting-input' || phase === 'blocked' || phase === 'waiting')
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
