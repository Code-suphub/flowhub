// The legacy native/browser adapters return extensible plugin records. Keep this
// boundary local; no global Window declarations are shared with other entries.
export type Data = Record<string, any>;
export interface SearchItem extends Data {
  type: string; id?: string | number; title?: string; toolId?: string;
  usageSection?: string; content?: string; path?: string; url?: string;
}
export interface SearchSnapshot {
  state: Data; items: SearchItem[];
  plan: null | { from: number; to: number; before: number; after: number; groups: {id:string;start:number}[] };
  paging: {loading: boolean; hasMore: boolean}; statusText: string;
  startupError: string; sourceErrors: Record<string, string>;
  updateState: Data | null; launcherPinned: boolean; showUncachedWebIcons: boolean;
  loadedWebIcons: Set<string>; failedWebIcons: Set<string>;
  timing?: {run: unknown; startedAt:number};
}
export interface SearchController {
  ready: Promise<void>; handlers: Record<string, (event?: any) => void>;
  retryStartup(): Promise<void>;
  state: Data; resultWindow: {heights: Map<string,number>};
  render(options?: {preserveScroll?: boolean}): void;
  resultsCommitted():void;
  returnToSearch(): void; setScope(scope:string): void; setClipboardKind(kind:string): void;
  setClipboardFilters(filters:{kind?:string;source?:string|null;pinnedOnly?:boolean}):void;refreshClipboard():Promise<void>;
  executeAction(key:string,kind:'result'|'clipboard',action:string):void;
  requestCommands():void;
  requestQueryHistory():void;recallQuery(entry:import('./query-history').QueryConditions):void;
  preserveSearchFocus(event: any): void; activateScopeControl(button: HTMLElement): void;
  selectResult(index: number, options?: {reveal?: boolean}): void;
  togglePin(): Promise<boolean>; dispose(): void;
  confirmClipboardDelete(): Promise<void>; cancelClipboardDelete():void;
}
export type SearchHost = Window & {
  createFlowHubSearchController(root: HTMLElement, publish: (snapshot: SearchSnapshot) => void,integration?:{onQueryUsed(entry:import('./query-history').QueryConditions):void}): SearchController;
  weborg: Data; FlowHubCommandStore?: Data;
  flowhubSearchTiming?: {commit(run:unknown, startedAt:number):void};
  FlowHubMemoCatalog?: {categorySegments(category:string): string[]};
  FlowHubUrl?: {
    clipboardLink(item?:SearchItem):string;
    parse(query:string):{mode:'url'; rows:[string,string][]} | {mode:'codec'} | null;
  };
  FlowHubPortCommands: {formatStartedAt(value:string):string;formatElapsed(value:string):string};
};
export const host = window as unknown as SearchHost;
