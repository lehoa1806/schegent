// FR-R4-F06 (FR-008; contract D, D5) -- the navigations a surface may ask the dashboard shell for.
// Lives in `lib/` so components read the context contract without inverting `components -> dashboard`.

/** The context key `App.svelte` publishes under and a surface reads. */
export const DASHBOARD_NAVIGATION = Symbol('schegent.dashboard.navigation');

/** What a surface may ask the dashboard shell to do. */
export interface DashboardNavigation {
  /**
   * Open the Settings route on its Backends section, with the Installed backends heading in view.
   * Changes no host state and posts nothing.
   */
  readonly openBackendSettings: () => void;
  /**
   * Open the Settings route on its Queues section, with focus on the page's heading, as the top
   * navigation opens a page. Changes no host state and posts nothing.
   */
  readonly openQueueSettings: (fromPointer?: boolean) => void;
}
