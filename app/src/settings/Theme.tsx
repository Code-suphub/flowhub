import { Select } from '../shared/controls';
import { themes, useAppearance } from '../shared/Appearance';
import { Row } from './fields';
import { readonly } from './api';

export function Theme() {
  const { value, resolved, change } = useAppearance();

  const preview = readonly();
  const noteParts = [
    value === 'system' ? `当前为${resolved}主题` : '',
    preview ? '仅在此浏览器生效' : '',
  ].filter(Boolean);
  return <Row label="外观主题" note={noteParts.join(' · ') || undefined}>
    <Select label="外观主题" value={value} options={themes} onChange={change} />
  </Row>;
}
