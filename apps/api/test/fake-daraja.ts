import http from "node:http";
import type { AddressInfo } from "node:net";

/** What the fake answers when asked about a prompt: still on the phone, or how it ended. */
export type QueryReply = "processing" | { code: string; desc?: string };

/**
 * A stand-in for Safaricom Daraja, so tests never touch the real network. It checks the
 * consumer key and secret like Daraja does, records every request it gets, and answers
 * status checks from `results` (set by the test), "still processing" by default.
 */
export async function startFakeDaraja(creds: { key: string; secret: string }) {
  const pushes: Record<string, any>[] = [];
  const queries: Record<string, any>[] = [];
  const results = new Map<string, QueryReply>();
  const state = { tokenCalls: 0, nextPushError: null as null | { status: number; body: unknown } };
  let n = 0;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === "" ? "" : JSON.stringify(body));
      };
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && url.pathname === "/oauth/v1/generate") {
        state.tokenCalls++;
        const want = `Basic ${Buffer.from(`${creds.key}:${creds.secret}`).toString("base64")}`;
        // Daraja answers wrong keys with a 400 and an empty body
        return req.headers.authorization === want ? send(200, { access_token: `token-${state.tokenCalls}`, expires_in: "3599" }) : send(400, "");
      }
      if (!String(req.headers.authorization ?? "").startsWith("Bearer token-")) {
        return send(401, { errorCode: "404.001.03", errorMessage: "Invalid Access Token" });
      }
      const body = raw ? JSON.parse(raw) : {};
      if (url.pathname === "/mpesa/stkpush/v1/processrequest") {
        pushes.push(body);
        if (state.nextPushError) {
          const e = state.nextPushError;
          state.nextPushError = null;
          return send(e.status, e.body);
        }
        n++;
        return send(200, {
          MerchantRequestID: `29115-${n}`, CheckoutRequestID: `ws_CO_TEST_${n}`, ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing", CustomerMessage: "Success. Request accepted for processing",
        });
      }
      if (url.pathname === "/mpesa/stkpushquery/v1/query") {
        queries.push(body);
        const r = results.get(body.CheckoutRequestID) ?? "processing";
        if (r === "processing") return send(500, { requestId: "x", errorCode: "500.001.1001", errorMessage: "The transaction is being processed" });
        return send(200, {
          ResponseCode: "0", ResponseDescription: "The service request has been accepted successsfully",
          MerchantRequestID: "29115-x", CheckoutRequestID: body.CheckoutRequestID, ResultCode: r.code, ResultDesc: r.desc ?? "",
        });
      }
      send(404, { errorMessage: "Not found" });
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    pushes, queries, results, state,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}