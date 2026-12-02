/**
 * Lightweight ID-based invalidation event contract and O(1) matcher for Nav/Sidebar & Editor views.
 * Views only react when the changed resourceId or parentPath matches what is currently visible.
 */

export type ResourceChangeAction = 'created' | 'updated' | 'renamed' | 'deleted';

export type ResourceKind = 'file' | 'directory' | 'note' | 'kanban' | 'room' | 'session';

export interface ResourceChangePayload {
  action: ResourceChangeAction;
  resourceId: string;
  parentPath?: string;
  nextPath?: string;
  kind?: ResourceKind;
}

export interface VisibleResourceScope {
  activeResourceId?: string;
  expandedParents?: ReadonlySet<string>;
}

export interface ResourceChangeMatch {
  matched: boolean;
  affectsActive: boolean;
  affectsSidebar: boolean;
  action: ResourceChangeAction;
  resourceId: string;
  nextPath?: string;
}

export function parentOfPath(resourcePath: string): string {
  const trimmed = resourcePath.endsWith('/') && resourcePath.length > 1
    ? resourcePath.slice(0, -1)
    : resourcePath;
  const idx = trimmed.lastIndexOf('/');
  return idx <= 0 ? '/' : trimmed.slice(0, idx);
}

/**
 * O(1) check whether a lightweight SSE resource.changed notification affects the current view.
 * Unrelated projects, collapsed directories, or inactive resources are ignored with zero HTTP calls.
 */
export function matchResourceChange(
  payload: ResourceChangePayload,
  view: VisibleResourceScope,
): ResourceChangeMatch {
  const affectsActive =
    Boolean(view.activeResourceId) &&
    (view.activeResourceId === payload.resourceId ||
      (payload.action === 'deleted' &&
        view.activeResourceId!.startsWith(`${payload.resourceId}/`)));

  const parent = payload.parentPath ?? parentOfPath(payload.resourceId);
  const nextParent = payload.nextPath ? parentOfPath(payload.nextPath) : undefined;
  const affectsSidebar = Boolean(
    view.expandedParents &&
      (view.expandedParents.has(parent) ||
        view.expandedParents.has(payload.resourceId) ||
        (nextParent !== undefined && view.expandedParents.has(nextParent))),
  );

  return {
    matched: affectsActive || affectsSidebar,
    affectsActive,
    affectsSidebar,
    action: payload.action,
    resourceId: payload.resourceId,
    nextPath: payload.nextPath,
  };
}
