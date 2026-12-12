export const defaultTransparency = 75;
export const maxTransparency = 90;
export function validTransparency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxTransparency;
}
