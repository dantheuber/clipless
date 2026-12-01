/**
 * A tab's say over leaving it. The shell calls the active tab's guard with the tab change;
 * the guard runs it at once, later, or never (spec 14.4, 15.5).
 */
export type NavigationGuard = (go: () => void) => void;
