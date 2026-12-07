import type { Unit } from "./api";

const SHORT: Record<Unit, string> = {
  PCS: "pcs", KG: "kg", G: "g", L: "L", ML: "ml", M: "m", PACK: "packs", BOX: "boxes", DOZEN: "dozen",
};
const WHOLE = new Set<Unit>(["PCS", "PACK", "BOX", "DOZEN"]);

export const isWholeUnit = (unit: Unit) => WHOLE.has(unit);
export const unitShort = (unit: Unit) => SHORT[unit];

/** 12500, "KG" -> "12.5 kg"; 40000, "PCS" -> "40 pcs" */
export function formatQty(milli: number, unit?: Unit, withUnit = true): string {
  const n = (milli / 1000).toLocaleString("en-KE", { maximumFractionDigits: 3 });
  return withUnit && unit ? `${n} ${SHORT[unit]}` : n;
}

/** "12.5" -> 12500. Negative allowed when asked. Returns null when it is not a valid quantity for the unit. */
export function parseQtyInput(text: string, unit: Unit, allowNegative = false): number | null {
  const t = text.trim().replace(/,/g, "");
  const m = /^(-)?(\d+)(?:\.(\d{1,3}))?$/.exec(t);
  if (!m || (m[1] && !allowNegative)) return null;
  const milli = Number(m[2]) * 1000 + Number((m[3] ?? "").padEnd(3, "0"));
  if (WHOLE.has(unit) && milli % 1000 !== 0) return null;
  return m[1] ? -milli : milli;
}