// WebKit can omit the transparency query. AppKit also supplies its own signal.
export const solidMaterialQuery =
  '(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)';
