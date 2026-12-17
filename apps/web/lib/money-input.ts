import { parseMoney } from "@kyapta/money";

export function toCents(text: string): number | null {
  if (!text.trim()) return null;
  try {
    const c = parseMoney(text);
    return c >= 0 ? c : null;
  } catch {
    return null;
  }
}