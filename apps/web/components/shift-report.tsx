"use client";

import { formatMoney } from "@kyapta/money";
import type { BusinessSettings, Shift } from "@/lib/api";
import { MOVEMENT_LABEL } from "./shift-forms";

const money = (c: number) => formatMoney(c).replace("KES ", "");
const when = (iso: string) => new Date(iso).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" });

/**
 * The shift report: an X report while the shift is open (managers only), the Z
 * report once it is closed. Printable on till paper like a receipt.
 */
export function ShiftReport({ shift, settings }: { shift: Shift; settings: BusinessSettings | null }) {
  const s = shift.sales;
  const v = shift.varianceCents;
  return (
    <div className="receipt print-area" aria-label="Shift report">
      <div className="receipt-center">
        <strong>{settings?.name ?? ""}</strong>
        <div>{shift.branchName}</div>
        <div><strong>{shift.status === "CLOSED" ? "Z REPORT · SHIFT CLOSED" : "X REPORT · SHIFT OPEN"}</strong></div>
      </div>
      <div className="receipt-rule" />
      <div className="receipt-row"><span>Cashier</span><span>{shift.cashier}</span></div>
      <div className="receipt-row"><span>Opened</span><span>{when(shift.openedAt)}</span></div>
      {shift.closedAt && <div className="receipt-row"><span>Closed</span><span>{when(shift.closedAt)}</span></div>}
      {shift.closedBy && shift.closedBy !== shift.cashier && <div className="receipt-row"><span>Closed by</span><span>{shift.closedBy}</span></div>}
      <div className="receipt-rule" />

      <div className="receipt-row"><span>Sales</span><span>{s.count}</span></div>
      {s.voided > 0 && <div className="receipt-row"><span>Voided</span><span>{s.voided}</span></div>}
      {s.totalCents !== undefined && (
        <>
          <div className="receipt-row receipt-total"><span>TAKINGS</span><span>{money(s.totalCents)}</span></div>
          <div className="receipt-row"><span>Cash</span><span>{money(s.byMethod!.CASH)}</span></div>
          <div className="receipt-row"><span>M-Pesa</span><span>{money(s.byMethod!.MPESA)}</span></div>
          <div className="receipt-row"><span>Card</span><span>{money(s.byMethod!.CARD)}</span></div>
          {(s.byMethod!.ACCOUNT ?? 0) !== 0 && <div className="receipt-row"><span>On account</span><span>{money(s.byMethod!.ACCOUNT)}</span></div>}
          {(s.discountCents ?? 0) > 0 && <div className="receipt-row muted"><span>Discounts given</span><span>{money(s.discountCents!)}</span></div>}
          {(s.taxCents ?? 0) > 0 && <div className="receipt-row muted"><span>VAT</span><span>{money(s.taxCents!)}</span></div>}
        </>
      )}
      <div className="receipt-rule" />

      {shift.movements.length > 0 && (
        <>
          {shift.movements.map((m, i) => (
            <div key={i}>
              <div className="receipt-row"><span>{MOVEMENT_LABEL[m.kind].split(" (")[0]}</span><span>{m.kind === "PAY_IN" ? "+" : "−"}{money(m.amountCents)}</span></div>
              <div className="muted small">{m.reason} · {m.user}</div>
            </div>
          ))}
          <div className="receipt-rule" />
        </>
      )}

      {(shift.accountPaymentsCents ?? 0) > 0 && (
        <>
          <div className="receipt-row"><span>Paid off accounts, cash ({shift.accountPaymentsCount})</span><span>+{money(shift.accountPaymentsCents!)}</span></div>
          <div className="receipt-rule" />
        </>
      )}

      {(shift.refundsCents ?? 0) > 0 && (
        <>
          <div className="receipt-row"><span>Cash refunds ({shift.refundsCount})</span><span>−{money(shift.refundsCents!)}</span></div>
          <div className="receipt-rule" />
        </>
      )}

      <div className="receipt-row"><span>Opening float</span><span>{money(shift.openingFloatCents)}</span></div>
      {shift.expectedCashCents !== undefined ? (
        <div className="receipt-row receipt-total"><span>EXPECTED CASH</span><span>{money(shift.expectedCashCents)}</span></div>
      ) : (
        <div className="receipt-center muted">Expected cash is shown after you count and close.</div>
      )}
      {shift.countedCashCents !== null && <div className="receipt-row receipt-total"><span>COUNTED</span><span>{money(shift.countedCashCents)}</span></div>}
      {v !== null && (
        <div className={`receipt-row receipt-total variance ${v < 0 ? "short" : v > 0 ? "over" : "exact"}`}>
          <span>{v < 0 ? "SHORT" : v > 0 ? "OVER" : "EXACT"}</span><span>{v === 0 ? "0.00" : money(Math.abs(v))}</span>
        </div>
      )}
      {shift.denominations && (
        <div className="muted small" style={{ marginTop: 6 }}>
          {Object.entries(shift.denominations.notes).sort(([a], [b]) => Number(b) - Number(a)).map(([n, c]) => `${c} × ${n}`).join(", ")}
          {shift.denominations.coinsCents > 0 && `, coins ${money(shift.denominations.coinsCents)}`}
        </div>
      )}
      {shift.closeNote && <div className="muted small">Note: {shift.closeNote}</div>}
    </div>
  );
}