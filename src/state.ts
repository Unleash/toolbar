import type {
  DragPosition,
  FlagMetadata,
  FlagOverride,
  FlagValue,
  StorageMode,
  ToolbarEvent,
  ToolbarEventListener,
  ToolbarState,
  UnleashContext,
  UnleashVariant,
} from './types';

/**
 * Helper to set a cookie with proper encoding
 */
async function setCookie(name: string, value: string, maxAgeSeconds: number): Promise<void> {
  if (typeof document === 'undefined') return;

  const encodedValue = encodeURIComponent(value);

  // Use Cookie Store API if available, fallback to document.cookie
  if ('cookieStore' in window) {
    try {
      await window.cookieStore.set({
        name,
        value: encodedValue,
        path: '/',
        sameSite: 'lax',
        expires: Date.now() + maxAgeSeconds * 1000,
      });
      return;
    } catch {
      // Fallback to document.cookie if Cookie Store API fails
    }
  }

  // Fallback for browsers without Cookie Store API
  const cookieParts = [
    `${name}=${encodedValue}`,
    'path=/',
    `max-age=${maxAgeSeconds}`,
    'SameSite=Lax',
  ];

  // biome-ignore lint/suspicious/noDocumentCookie: Fallback for browsers without Cookie Store API
  document.cookie = cookieParts.join('; ');
}

/**
 * Helper to delete a cookie
 */
async function deleteCookie(name: string): Promise<void> {
  if (typeof document === 'undefined') return;

  // Use Cookie Store API if available, fallback to document.cookie
  if ('cookieStore' in window) {
    try {
      await window.cookieStore.delete(name);
      return;
    } catch {
      // Fallback to document.cookie if Cookie Store API fails
    }
  }

  // Fallback for browsers without Cookie Store API
  // biome-ignore lint/suspicious/noDocumentCookie: Fallback for browsers without Cookie Store API
  document.cookie = `${name}=; path=/; max-age=0`;
}

/**
 * Event emitter for toolbar state changes
 */
class EventEmitter {
  private listeners: Set<ToolbarEventListener> = new Set();
  // Events waiting for the queued microtask flush, keyed by type so a burst of
  // the same event collapses into one notification
  private scheduled: Map<ToolbarEvent['type'], ToolbarEvent> = new Map();
  private flushQueued = false;

  subscribe(listener: ToolbarEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ToolbarEvent): void {
    this.dispatch(event);
  }

  /**
   * Deliver on the next microtask instead of inline, coalescing repeats of the
   * same event type into a single notification.
   *
   * Used for events raised by a flag *evaluation*, which can happen while a
   * framework is rendering. Notifying a subscriber inline there means its
   * setState lands mid-render — React rejects that with "Cannot update a
   * component while rendering a different component". A microtask runs as soon
   * as the current call stack unwinds (same frame, before paint) but outside
   * any render phase.
   *
   * Scheduled with a resolved promise rather than `queueMicrotask` so that test
   * suites running under fake timers — which can stub `queueMicrotask` — still
   * receive the notification.
   */
  emitDeferred(event: ToolbarEvent): void {
    this.scheduled.set(event.type, event);

    if (this.flushQueued) return;
    this.flushQueued = true;

    Promise.resolve().then(() => {
      this.flushQueued = false;
      const events = Array.from(this.scheduled.values());
      this.scheduled.clear();
      for (const scheduledEvent of events) {
        this.dispatch(scheduledEvent);
      }
    });
  }

  private dispatch(event: ToolbarEvent): void {
    // Snapshot the set: iterating it live would also visit listeners added
    // while this dispatch is running, handing them an event they subscribed
    // too late for. The membership check covers the mirror case the snapshot
    // opens up — a listener unsubscribed by an earlier listener in this same
    // loop must not still be called from the stale array.
    Array.from(this.listeners).forEach((listener) => {
      if (!this.listeners.has(listener)) return;

      try {
        listener(event);
      } catch (error) {
        console.error('[Unleash Toolbar] Error in event listener:', error);
      }
    });
  }
}

const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Storage abstraction for different persistence modes
 */
class StorageAdapter {
  private enableCookieSync: boolean = false;
  private needsSave = false;
  private nextCookieRefresh = 0;

  get requiresSave(): boolean {
    return this.needsSave || (this.enableCookieSync && Date.now() >= this.nextCookieRefresh);
  }

  constructor(
    private mode: StorageMode,
    private key: string,
  ) {}

  /**
   * Enable or disable cookie synchronization for SSR support
   * Should be enabled by Next.js integration
   */
  setCookieSyncEnabled(enabled: boolean): void {
    this.enableCookieSync = enabled;
  }

  private getStorage(): Storage | null {
    if (typeof window === 'undefined') return null;

    switch (this.mode) {
      case 'local':
        return window.localStorage;
      case 'session':
        return window.sessionStorage;
      default:
        return null;
    }
  }

  /**
   * Syncs state to cookies for server-side access (Next.js SSR)
   * Only runs when explicitly enabled via setCookieSyncEnabled()
   */
  private syncToCookies(value: string): void {
    if (!this.enableCookieSync) return;
    if (typeof document === 'undefined') return;

    try {
      // Keep the seven-day cookie alive in long-running tabs even when no flags change.
      setCookie('unleash-toolbar-state', value, 7 * SECONDS_PER_DAY);
      this.nextCookieRefresh = Date.now() + SECONDS_PER_DAY * 1000;
    } catch (error) {
      console.error('[Unleash Toolbar] Failed to sync state to cookies:', error);
    }
  }

  load(): ToolbarState | null {
    const storage = this.getStorage();
    if (!storage) return null;

    try {
      const data = storage.getItem(this.key);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      console.error('[Unleash Toolbar] Failed to load state from storage:', error);
      return null;
    }
  }

  save(state: ToolbarState): void {
    const storage = this.getStorage();
    if (!storage) return;

    try {
      const value = JSON.stringify(state);
      storage.setItem(this.key, value);
      this.syncToCookies(value);
      this.needsSave = false;
    } catch (error) {
      this.needsSave = true;
      console.error('[Unleash Toolbar] Failed to save state to storage:', error);
    }
  }

  clear(): void {
    const storage = this.getStorage();
    if (!storage) return;

    try {
      storage.removeItem(this.key);
      this.needsSave = true;
      // Also clear the cookie if sync was enabled
      if (this.enableCookieSync) {
        deleteCookie('unleash-toolbar-state');
      }
    } catch (error) {
      console.error('[Unleash Toolbar] Failed to clear storage:', error);
    }
  }
}

// The SDK wrapper creates fresh context and variant objects on the render path.
// Compare their nested fields without serializing the entire toolbar on each read.
// Comparison and snapshots assume plain, acyclic objects matching the SDK types.
// If those types gain nested fields, update the snapshots to copy them too.
function sameEvaluationValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;

  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.propertyIsEnumerable.call(b, key) &&
        sameEvaluationValue(Reflect.get(a, key), Reflect.get(b, key)),
    )
  );
}

// SDK callers may reuse and mutate payloads between evaluations.
function snapshotValue(value: FlagValue): FlagValue {
  if (value === null || typeof value !== 'object') return value;
  return value.payload ? { ...value, payload: { ...value.payload } } : { ...value };
}

/**
 * Core state manager for the toolbar
 */
export class ToolbarStateManager {
  private state: ToolbarState;
  private eventEmitter: EventEmitter;
  private storage: StorageAdapter;
  private sortAlphabetically: boolean;

  constructor(
    storageMode: StorageMode = 'local',
    storageKey: string = 'unleash-toolbar-state',
    sortAlphabetically: boolean = false,
  ) {
    this.eventEmitter = new EventEmitter();
    this.storage = new StorageAdapter(storageMode, storageKey);
    this.sortAlphabetically = sortAlphabetically;

    // Try to load persisted state
    const persistedState = this.storage.load();
    this.state = persistedState || this.getInitialState();
  }

  private getInitialState(): ToolbarState {
    return {
      flags: {},
      contextOverrides: {},
    };
  }

  private persist(): void {
    this.storage.save(this.state);
  }

  /**
   * Apply override to a default value (same logic as wrapper)
   */
  private applyOverride(
    defaultValue: boolean | UnleashVariant | null,
    override: FlagOverride | null,
  ): boolean | UnleashVariant | null {
    if (!override) return defaultValue;

    if (override.type === 'flag') {
      return override.value;
    }

    if (override.type === 'variant') {
      // For variant overrides, create a variant object
      if (typeof defaultValue === 'object' && defaultValue !== null && 'name' in defaultValue) {
        return {
          ...defaultValue,
          name: override.variantKey,
          enabled: true,
        };
      }
      // If default was not a variant, create a new one
      return {
        name: override.variantKey,
        enabled: true,
      };
    }

    // Exhaustiveness check (for future-proofing)
    const _exhaustive: never = override;
    return _exhaustive;
  }

  /**
   * Re-evaluate all known flags (used when SDK configuration updates)
   */
  reEvaluateAllFlags(
    evaluator: (flagName: string) => { defaultValue: FlagValue; effectiveValue: FlagValue },
  ): void {
    const flagNames = Object.keys(this.state.flags);

    flagNames.forEach((flagName) => {
      const existing = this.state.flags[flagName];
      if (!existing) return;

      try {
        const { defaultValue, effectiveValue } = evaluator(flagName);

        // Update flag metadata with new default value
        this.state.flags[flagName] = {
          ...existing,
          lastDefaultValue: snapshotValue(defaultValue),
          lastEffectiveValue: snapshotValue(effectiveValue),
        };
      } catch (error) {
        // If evaluation fails, keep existing data
        console.error(`[Unleash Toolbar] Failed to re-evaluate flag ${flagName}:`, error);
      }
    });

    this.persist();

    this.eventEmitter.emit({
      type: 'sdk_updated',
      timestamp: Date.now(),
    });
  }

  /**
   * Get the current state (immutable copy)
   */
  getState(): ToolbarState {
    return JSON.parse(JSON.stringify(this.state));
  }

  /**
   * Subscribe to state change events
   */
  subscribe(listener: ToolbarEventListener): () => void {
    return this.eventEmitter.subscribe(listener);
  }

  /**
   * Record a flag evaluation.
   *
   * Called from inside `isEnabled()`/`getVariant()`, so it runs on the app's
   * render path. The first sighting of a flag changes the list the toolbar
   * shows, which does need a notification — but it is delivered on the next
   * microtask (see `emitDeferred`), never inline, so a subscriber's setState
   * can't land in the middle of a React render. Re-evaluations of an
   * already-known flag notify nobody.
   */
  recordEvaluation(
    name: string,
    flagType: 'flag' | 'variant',
    defaultValue: boolean | UnleashVariant | null,
    effectiveValue: boolean | UnleashVariant | null,
    context: UnleashContext,
  ): void {
    const existing = this.state.flags[name];
    if (
      !this.storage.requiresSave &&
      existing?.flagType === flagType &&
      sameEvaluationValue(existing.lastDefaultValue, defaultValue) &&
      sameEvaluationValue(existing.lastEffectiveValue, effectiveValue) &&
      sameEvaluationValue(existing.lastContext, context)
    ) {
      return;
    }

    this.state.flags[name] = {
      flagType,
      lastDefaultValue: snapshotValue(defaultValue),
      lastEffectiveValue: snapshotValue(effectiveValue),
      lastContext: context.properties
        ? { ...context, properties: { ...context.properties } }
        : { ...context },
      override: existing?.override || null,
    };

    this.persist();

    // Only a new flag changes what the toolbar has to show
    if (!existing) {
      this.eventEmitter.emitDeferred({
        type: 'sdk_updated',
        timestamp: Date.now(),
      });
    }
  }

  /**
   * Set or clear a flag override
   */
  setFlagOverride(name: string, override: FlagOverride | null): void {
    if (!this.state.flags[name]) {
      // Infer flag type from override type (shouldn't happen in normal flow)
      const flagType = override?.type === 'variant' ? 'variant' : 'flag';
      this.state.flags[name] = {
        flagType,
        lastDefaultValue: null,
        lastEffectiveValue: this.applyOverride(null, override),
        lastContext: null,
        override,
      };
    } else {
      this.state.flags[name].override = override;

      // Recalculate effective value based on new override
      const defaultValue = this.state.flags[name].lastDefaultValue;
      this.state.flags[name].lastEffectiveValue = this.applyOverride(defaultValue, override);
    }

    this.persist();

    // Synchronous on purpose, unlike the evaluation path (see `emitDeferred`).
    // The toolbar's own keyboard handlers call `focusWithin()` straight after
    // setting an override, relying on this re-render to have swapped the
    // control in; deferred, focus drops to the body.
    this.eventEmitter.emit({
      type: 'flag_override_changed',
      name,
      override,
      timestamp: Date.now(),
    });
  }

  /**
   * Get flag override
   */
  getFlagOverride(name: string): FlagOverride | null {
    return this.state.flags[name]?.override || null;
  }

  /**
   * Set context overrides
   */
  setContextOverride(context: Partial<UnleashContext>): void {
    this.state.contextOverrides = {
      ...this.state.contextOverrides,
      ...context,
    };

    this.persist();

    this.eventEmitter.emit({
      type: 'context_override_changed',
      contextOverrides: this.state.contextOverrides,
    });
  }

  /**
   * Remove a specific context override field
   */
  removeContextOverride(fieldName: keyof UnleashContext): void {
    const newOverrides = { ...this.state.contextOverrides };
    delete newOverrides[fieldName];

    // Replace entire context overrides object
    this.state.contextOverrides = newOverrides;
    this.persist();

    this.eventEmitter.emit({
      type: 'context_override_changed',
      contextOverrides: this.state.contextOverrides,
    });
  }

  /**
   * Get merged context (original + overrides)
   */
  getMergedContext(baseContext: UnleashContext = {}): UnleashContext {
    return {
      ...baseContext,
      ...this.state.contextOverrides,
      properties: {
        ...(baseContext.properties || {}),
        ...(this.state.contextOverrides.properties || {}),
      },
    };
  }

  /**
   * Reset all flag overrides
   */
  resetOverrides(): void {
    Object.keys(this.state.flags).forEach((name) => {
      this.state.flags[name].override = null;

      // Recalculate effective value (will match default)
      const defaultValue = this.state.flags[name].lastDefaultValue;
      this.state.flags[name].lastEffectiveValue = defaultValue;

      // Emit event for each flag override removal
      this.eventEmitter.emit({
        type: 'flag_override_changed',
        name,
        override: null,
        timestamp: Date.now(),
      });
    });

    this.persist();
  }

  /**
   * Reset context overrides
   */
  resetContextOverrides(): void {
    this.state.contextOverrides = {};

    this.persist();

    this.eventEmitter.emit({
      type: 'context_override_changed',
      contextOverrides: {},
    });
  }

  /**
   * Set toolbar visibility state
   */
  setVisibility(isVisible: boolean): void {
    this.state.isVisible = isVisible;
    this.persist();
  }

  /**
   * Get toolbar visibility state
   */
  getVisibility(): boolean | undefined {
    return this.state.isVisible;
  }

  /**
   * Persist the position chosen by dragging the toolbar
   */
  setDragPosition(position: DragPosition): void {
    this.state.dragPosition = position;
    this.persist();
  }

  /**
   * Get the persisted drag position (undefined if never dragged)
   */
  getDragPosition(): DragPosition | undefined {
    return this.state.dragPosition;
  }

  /**
   * Clear all persisted data
   */
  clearPersistence(): void {
    this.storage.clear();
  }

  /**
   * Get all flag names in evaluation order (insertion order) or alphabetically
   */
  getFlagNames(): string[] {
    const names = Object.keys(this.state.flags);
    return this.sortAlphabetically ? names.sort() : names;
  }

  /**
   * Get metadata for a specific flag
   */
  getFlagMetadata(name: string): FlagMetadata | null {
    return this.state.flags[name] || null;
  }

  /**
   * Enable cookie synchronization for server-side rendering support
   * Should be called by Next.js integration when SSR is needed
   */
  enableCookieSync(): void {
    this.storage.setCookieSyncEnabled(true);
  }
}
