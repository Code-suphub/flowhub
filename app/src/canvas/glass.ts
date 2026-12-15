// Match the previous default's native opacity (70%) on the linear scale.
export const defaultTransparency = 30;
export const maxTransparency = 90;
export function validTransparency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxTransparency;
}
