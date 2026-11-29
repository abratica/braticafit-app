// WHOOP: the OAuth return (GET, from the client's browser) and webhooks (POST, from WHOOP).
import { APP_URL } from "../_shared/email.ts";
import { whoopFinishConnect, whoopVerify, whoopWebhook } from "../_shared/whoop.ts";

const back = (result: string) => new Response(null, { status: 302, headers: { Location: `${APP_URL}?whoop=${result}` } });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (error) return back(error === "access_denied" ? "cancelled" : "error");
    if (!code || !state) return back("error");
    try {
      await whoopFinishConnect(code, state);
      return back("connected");
    } catch (e) {
      console.error("whoop connect", (e as Error).message);
      return back("error");
    }
  }
  if (req.method === "POST") {
    const raw = await req.text();
    const ok = await whoopVerify(raw, req.headers.get("X-WHOOP-Signature-Timestamp"), req.headers.get("X-WHOOP-Signature"));
    if (!ok) return new Response("bad signature", { status: 401 });
    let payload: any = {};
    try { payload = JSON.parse(raw); } catch { return new Response("ok"); }
    // Answer WHOOP right away; copy the new numbers in the background.
    const work = whoopWebhook(payload).catch((e) => console.error("whoop webhook", (e as Error).message));
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(work); else await work;
    return new Response("ok");
  }
  return new Response("method", { status: 405 });
});
