"use client";

import { useState } from "react";
import { formatMoney } from "@kyapta/money";
import { shortDay } from "@/lib/dates";

export interface DayValue { date: string; cents: number; detail?: string }

export function DailyChart({ days, height = 220, width = 760, label }: { days: DayValue[]; height?: number; width?: number; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const pad = { top: 12, right: 8, bottom: 26, left: 64 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const max = Math.max(0, ...days.map((d) => d.cents));
  const min = Math.min(0, ...days.map((d) => d.cents));
  const top = niceCeil(max === min ? 100_00 : max);
  const bottom = min < 0 ? -niceCeil(-min) : 0;
  const y = (c: number) => pad.top + ((top - c) / (top - bottom)) * plotH;
  const zero = y(0);
  const slot = plotW / Math.max(days.length, 1);
  const barW = Math.max(2, Math.min(28, slot * 0.6));
  const ticks = [bottom, ...[0.5, 1].map((f) => top * f)].filter((v, i, a) => a.indexOf(v) === i);
  const labelEvery = Math.ceil(days.length / 8);

  return (
    <div className="daily-chart" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} style={{ width: "100%", height: "auto", display: "block" }}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className={t === 0 ? "chart-zero" : "chart-grid"} />
            <text x={pad.left - 8} y={y(t)} className="chart-axis" textAnchor="end" dominantBaseline="middle">{compact(t)}</text>
          </g>
        ))}
        {days.map((d, i) => {
          const cx = pad.left + slot * i + slot / 2;
          const h = Math.abs(y(d.cents) - zero);
          return (
            <g key={d.date}>
              {/* the whole column is the hover target, bigger than the bar */}
              <rect x={cx - slot / 2} y={pad.top} width={slot} height={plotH} fill="transparent"
                onMouseEnter={() => setHover(i)} onClick={() => setHover(i)} />
              {d.cents !== 0 && <path d={bar(cx - barW / 2, zero, barW, h, d.cents < 0)} className={`chart-bar${hover === i ? " on" : ""}`} pointerEvents="none" />}
              {i % labelEvery === 0 && (
                <text x={cx} y={height - 8} className="chart-axis" textAnchor="middle">{shortDay(d.date).replace(/^\w+ /, "")}</text>
              )}
            </g>
          );
        })}
      </svg>
      {hover !== null && days[hover] && (
        <div className="chart-tip" style={{ left: `${((pad.left + slot * hover + slot / 2) / width) * 100}%` }}>
          <strong>{shortDay(days[hover]!.date)}</strong>
          <span>{formatMoney(days[hover]!.cents)}</span>
          {days[hover]!.detail && <span className="muted">{days[hover]!.detail}</span>}
        </div>
      )}
    </div>
  );
}

/** A bar anchored to the baseline with its data end rounded (4px). */
function bar(x: number, base: number, w: number, h: number, down: boolean) {
  const r = Math.min(4, w / 2, h);
  if (!down) {
    const t = base - h;
    return `M${x},${base} V${t + r} Q${x},${t} ${x + r},${t} H${x + w - r} Q${x + w},${t} ${x + w},${t + r} V${base} Z`;
  }
  const b = base + h;
  return `M${x},${base} V${b - r} Q${x},${b} ${x + r},${b} H${x + w - r} Q${x + w},${b} ${x + w},${b - r} V${base} Z`;
}

/** Round up to 1, 2 or 5 × a power of ten, so axis labels are tidy. */
function niceCeil(cents: number) {
  const p = 10 ** Math.floor(Math.log10(cents));
  return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= cents)!;
}

/** 1250000 cents -> "12.5k" */
function compact(cents: number) {
  const kes = cents / 100;
  if (Math.abs(kes) >= 1_000_000) return `${+(kes / 1_000_000).toFixed(1)}M`;
  if (Math.abs(kes) >= 1_000) return `${+(kes / 1_000).toFixed(1)}k`;
  return String(Math.round(kes));
}