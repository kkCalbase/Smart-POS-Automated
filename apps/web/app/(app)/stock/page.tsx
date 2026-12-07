"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { formatMoney } from "@kyapta/money";
import { api, type Branch, type StockItem, type StockList, type StockReceipt, type StockReceiptSummary } from "@/lib/api";
import { formatQty, parseQtyInput, unitShort } from "@/lib/quantity";
import { useMe } from "@/components/app-shell";
import { ReceiveGoods } from "@/components/receive-goods";
import { StockAdjust } from "@/components/stock-adjust";
import { StockHistory } from "@/components/stock-history";

const PAGE_SIZE = 50;
type Panel = { mode: "receive" } | { mode: "adjust" | "history"; item: StockItem } | null;

/**
 * Stock: what each branch holds, what is running low, deliveries received.
 * Quantities change only through deliveries, adjustments and (soon) sales,
 * each one recorded in the product's history.
 */
export default function StockPage() {
  const { can } = useMe();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [data, setData] = useState<StockList | null>(null);
  const [receipts, setReceipts] = useState<StockReceiptSummary[]>([]);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"ALL" | "LOW" | "OUT">("ALL");
  const [page, setPage] = useState(0);
  const [panel, setPanel] = useState<Panel>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const canReceive = can("inventory.receive");
  const canAdjust = can("inventory.adjust");
  const canSeeCost = can("finance.view_cost");

  useEffect(() => {
    api<Branch[]>("/branches")
      .then((b) => { setBranches(b); setBranchId((cur) => cur || b[0]?.id || ""); })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load branches"));
  }, []);

  const load = useCallback(async () => {
    if (!branchId) return;
    const params = new URLSearchParams({ branchId, filter, limit: String(PAGE_SIZE), offset: String(page * PAGE_SIZE) });
    if (q.trim()) params.set("q", q.trim());
    try {
      const [list, grns] = await Promise.all([
        api<StockList>(`/stock?${params}`),
        api<StockReceiptSummary[]>(`/stock/receipts?branchId=${branchId}&limit=10`),
      ]);
      setData(list);
      setReceipts(grns);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load stock");
    }
  }, [branchId, filter, page, q]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  function open(next: Panel) {
    setPanel(next);
    setNotice(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function done(message: string) {
    setPanel(null);
    setNotice(message);
    await load();
  }

  if (!can("catalog.view")) return <div className="alert error">You do not have permission to view stock.</div>;

  const s = data?.summary;
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  const columns = 5 + (canSeeCost ? 1 : 0);

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Stock</h1>
          <div className="row" style={{ gap: 8, marginTop: 4 }}>
            {branches.length > 1 ? (
              <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setPage(0); setPanel(null); }} style={{ width: "auto" }}>
                {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
              </select>
            ) : (
              <p className="muted" style={{ margin: 0 }}>{branches[0] ? `${branches[0].code} · ${branches[0].name}` : "Loading…"}</p>
            )}
          </div>
        </div>
        {canReceive && <button onClick={() => open({ mode: "receive" })} disabled={!branchId}>Receive goods</button>}
      </div>

      {s && (
        <div className="stat-row">
          <Stat label="Products on sale" value={String(s.products)} />
          <Stat label="Running low" value={String(s.low)} tone={s.low ? "warn" : undefined} onClick={() => { setFilter("LOW"); setPage(0); }} />
          <Stat label="Out of stock" value={String(s.out)} tone={s.out ? "bad" : undefined} onClick={() => { setFilter("OUT"); setPage(0); }} />
          {s.valueCents !== undefined && <Stat label="Stock value at cost" value={formatMoney(s.valueCents)} />}
        </div>
      )}

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error" role="alert">{error}</div>}

      {panel?.mode === "receive" && (
        <ReceiveGoods branchId={branchId} canSeeCost={canSeeCost} onCancel={() => setPanel(null)}
          onDone={(r: StockReceipt) => done(`${r.number} saved: ${r.lines.length} product${r.lines.length === 1 ? "" : "s"} added to stock`)} />
      )}
      {panel?.mode === "adjust" && (
        <StockAdjust key={panel.item.product.id} item={panel.item} branchId={branchId} onCancel={() => setPanel(null)} onDone={done} />
      )}
      {panel?.mode === "history" && (
        <StockHistory key={panel.item.product.id} item={panel.item} branchId={branchId} onClose={() => setPanel(null)} />
      )}

      <div className="row wrap filters">
        <div className="segmented">
          {(["ALL", "LOW", "OUT"] as const).map((f) => (
            <button key={f} type="button" className={filter === f ? "on" : ""} onClick={() => { setFilter(f); setPage(0); }}>
              {f === "ALL" ? "All" : f === "LOW" ? `Low${s ? ` (${s.low})` : ""}` : `Out${s ? ` (${s.out})` : ""}`}
            </button>
          ))}
        </div>
        <input type="search" value={q} placeholder="Search name, SKU or scan a barcode"
          onChange={(e) => { setQ(e.target.value); setPage(0); }} style={{ flex: "1 1 260px" }} />
      </div>

      <section className="card" style={{ padding: 0, overflow: "hidden" }}>
        <table>
          <thead>
            <tr>
              <th>Product</th><th className="num">In stock</th><th className="num">Reorder at</th><th>Status</th>
              {canSeeCost && <th className="num">Value</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.items.length === 0 && (
              <tr><td colSpan={columns} className="muted" style={{ textAlign: "center", padding: 28 }}>
                {filter === "LOW" ? "Nothing is running low." : filter === "OUT" ? "Nothing is out of stock." : "No products match."}
              </td></tr>
            )}
            {data?.items.map((item) => (
              <tr key={item.product.id}>
                <td>
                  <div style={{ fontWeight: 600 }}>{item.product.name}</div>
                  <div className="muted small">{item.product.category ?? "No category"}</div>
                </td>
                <td className="num"><strong>{formatQty(item.qtyMilli, item.product.unit)}</strong></td>
                <td className="num">
                  <ReorderLevel item={item} branchId={branchId} editable={canReceive} onSaved={load} />
                </td>
                <td>
                  {item.status === "OUT" ? <span className="pill bad">Out</span>
                    : item.status === "LOW" ? <span className="pill warn">Low</span>
                    : <span className="pill good">OK</span>}
                </td>
                {canSeeCost && <td className="num muted">{item.valueCents == null ? "—" : formatMoney(item.valueCents).replace("KES ", "")}</td>}
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <button className="secondary small" onClick={() => open({ mode: "history", item })}>History</button>{" "}
                  {canAdjust && <button className="secondary small" onClick={() => open({ mode: "adjust", item })}>Adjust</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {pages > 1 && (
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <span className="muted small">Page {page + 1} of {pages}</span>
          <button className="secondary small" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <button className="secondary small" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}

      <Deliveries receipts={receipts} canSeeCost={canSeeCost} />
    </div>
  );
}

function Stat({ label, value, tone, onClick }: { label: string; value: string; tone?: "warn" | "bad"; onClick?: () => void }) {
  const body = (
    <>
      <span className="muted small">{label}</span>
      <strong className={tone ? `tone-${tone}` : undefined}>{value}</strong>
    </>
  );
  return onClick ? <button type="button" className="stat clickable" onClick={onClick}>{body}</button> : <div className="stat">{body}</div>;
}

/** Click the number to change it; Enter saves, Escape cancels. */
function ReorderLevel({ item, branchId, editable, onSaved }: {
  item: StockItem; branchId: string; editable: boolean; onSaved: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const shown = item.reorderLevelMilli ? formatQty(item.reorderLevelMilli, item.product.unit) : "—";

  if (!editable) return <span className="muted">{shown}</span>;
  if (!editing) {
    return (
      <button type="button" className="linklike" title="Change reorder level"
        onClick={() => { setText(item.reorderLevelMilli ? String(item.reorderLevelMilli / 1000) : ""); setEditing(true); setError(null); }}>
        {shown}
      </button>
    );
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const milli = text.trim() === "" ? 0 : parseQtyInput(text, item.product.unit);
    if (milli === null) return setError("Not valid");
    try {
      await api(`/stock/levels/${branchId}/${item.product.id}`, { method: "PUT", body: JSON.stringify({ reorderLevelMilli: milli }) });
      setEditing(false);
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    }
  }

  return (
    <form onSubmit={save} className="inline-edit">
      <input value={text} onChange={(e) => setText(e.target.value)} autoFocus inputMode="decimal"
        onKeyDown={(e) => e.key === "Escape" && setEditing(false)} aria-label={`Reorder level for ${item.product.name}`} />
      <span className="muted small">{unitShort(item.product.unit)}</span>
      <button type="submit" className="small">Save</button>
      {error && <span className="field-error">{error}</span>}
    </form>
  );
}

/** The branch's latest deliveries; click one to see what came in. */
function Deliveries({ receipts, canSeeCost }: { receipts: StockReceiptSummary[]; canSeeCost: boolean }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<StockReceipt | null>(null);

  async function toggle(id: string) {
    if (openId === id) return setOpenId(null);
    setOpenId(id);
    setDetail(null);
    setDetail(await api<StockReceipt>(`/stock/receipts/${id}`));
  }

  if (receipts.length === 0) return null;
  return (
    <section className="stack">
      <h3>Recent deliveries</h3>
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <table>
          <thead>
            <tr>
              <th>GRN</th><th>Date</th><th>Supplier</th><th>Received by</th><th className="num">Lines</th>
              {canSeeCost && <th className="num">Cost</th>}
            </tr>
          </thead>
          <tbody>
            {receipts.map((r) => (
              <DeliveryRows key={r.id} r={r} open={openId === r.id} detail={openId === r.id ? detail : null}
                canSeeCost={canSeeCost} onToggle={() => toggle(r.id)} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function DeliveryRows({ r, open, detail, canSeeCost, onToggle }: {
  r: StockReceiptSummary; open: boolean; detail: StockReceipt | null; canSeeCost: boolean; onToggle: () => void;
}) {
  return (
    <>
      <tr className="clickable-row" onClick={onToggle}>
        <td><code>{r.number}</code> <span className="muted small">{open ? "▾" : "▸"}</span></td>
        <td className="small">{new Date(r.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</td>
        <td>{r.supplierName ?? <span className="muted">—</span>}{r.supplierRef && <div className="muted small">{r.supplierRef}</div>}</td>
        <td className="small">{r.receivedBy}</td>
        <td className="num">{r.lines}</td>
        {canSeeCost && <td className="num">{r.totalCostCents == null ? "—" : formatMoney(r.totalCostCents).replace("KES ", "")}</td>}
      </tr>
      {open && (
        <tr className="detail-row">
          <td colSpan={canSeeCost ? 6 : 5}>
            {!detail ? <span className="muted small">Loading…</span> : (
              <ul className="delivery-lines">
                {detail.lines.map((l) => (
                  <li key={l.productId}>
                    <span>{l.name}</span>
                    <span>{formatQty(l.qtyMilli, l.unit)}{canSeeCost && l.unitCostCents != null && ` × ${formatMoney(l.unitCostCents)}`}</span>
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      )}
    </>
  );
}