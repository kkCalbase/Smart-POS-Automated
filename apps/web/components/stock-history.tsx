"use client";

import { useEffect, useState } from "react";
import { api, type StockItem, type StockMovement } from "@/lib/api";
import { formatQty } from "@/lib/quantity";
import { REASON_LABEL, signed } from "./stock-adjust";

const KIND_LABEL: Record<StockMovement["kind"], string> = {
  RECEIVE: "Delivery", ADJUST: "Adjustment", SALE: "Sale", RETURN: "Customer return",
  TRANSFER_IN: "Transfer in", TRANSFER_OUT: "Transfer out",
};

/** Every change to one product's stock in this branch, newest first. Nothing here can be edited. */
export function StockHistory({ item, branchId, onClose }: { item: StockItem; branchId: string; onClose: () => void }) {
  const [moves, setMoves] = useState<StockMovement[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { product } = item;

  useEffect(() => {
    api<StockMovement[]>(`/stock/movements/${product.id}?branchId=${branchId}&limit=100`)
      .then(setMoves)
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load history"));
  }, [product.id, branchId]);

  return (
    <section className="card stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3>History: {product.name}</h3>
        <button className="secondary small" onClick={onClose}>Close</button>
      </div>
      {error && <div className="alert error">{error}</div>}
      {moves?.length === 0 && <p className="muted">No stock movements yet.</p>}
      {moves && moves.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 360, overflow: "auto" }}>
          <table>
            <thead>
              <tr><th>When</th><th>What</th><th>Details</th><th>By</th><th className="num">Change</th><th className="num">Balance</th></tr>
            </thead>
            <tbody>
              {moves.map((m) => (
                <tr key={m.id}>
                  <td className="small">{new Date(m.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td>
                  <td>{KIND_LABEL[m.kind]}</td>
                  <td className="small">
                    {m.receiptNumber && <code>{m.receiptNumber}</code>}
                    {m.reason && REASON_LABEL[m.reason]}
                    {m.note && <div className="muted">{m.note}</div>}
                  </td>
                  <td className="small">{m.user ?? "—"}</td>
                  <td className={`num ${m.changeMilli < 0 ? "neg" : "pos"}`}>{signed(m.changeMilli, product.unit)}</td>
                  <td className="num"><strong>{formatQty(m.balanceAfterMilli, product.unit)}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}