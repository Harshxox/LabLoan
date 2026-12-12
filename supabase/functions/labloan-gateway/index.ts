const dashboard = "labloan_reservations?select=id,item_id,borrower,starts_at,ends_at,status,picked_up_at,returned_at&order=starts_at.desc&limit=100";
const routes = new Set([dashboard, "rpc/labloan_inventory", "rpc/labloan_reserve", "rpc/labloan_transition"]);
const configuredHash = Deno.env.get("LABLOAN_GATEWAY_KEY_HASH") ?? "LABLOAN_DEPLOY_TOKEN_HASH";
const project = Deno.env.get("SUPABASE_URL");
const keyring = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const serviceKey = keyring.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const encoder = new TextEncoder();

function json(status: number, message: string) {
  return Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });
}

async function validKey(header: string) {
  const supplied = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)?.[1];
  if (!supplied) return false;
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(supplied)));
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) {
    mismatch |= actual[i] ^ Number.parseInt(configuredHash.slice(i * 2, i * 2 + 2), 16);
  }
  return mismatch === 0;
}

Deno.serve(async (req) => {
  if (!project || !serviceKey || !/^[a-f0-9]{64}$/.test(configuredHash)) return json(503, "LabLoan gateway is not configured.");
  if (req.method !== "POST") return json(405, "Send a POST request.");
  if (!await validKey(req.headers.get("Authorization") ?? "")) return json(401, "Invalid gateway credential.");

  let input;
  try {
    const text = await req.text();
    if (text.length > 8192) return json(413, "Request too large.");
    input = JSON.parse(text);
  } catch {
    return json(400, "Send valid JSON.");
  }
  const { path, body } = input ?? {};
  if (!routes.has(path)) return json(404, "Unknown LabLoan operation.");
  if (path !== dashboard && (!body || typeof body !== "object" || Array.isArray(body))) {
    return json(400, "Supply an object for the operation.");
  }

  const headers = new Headers({ apikey: serviceKey });
  if (serviceKey.startsWith("eyJ")) headers.set("Authorization", `Bearer ${serviceKey}`);
  if (path !== dashboard) headers.set("Content-Type", "application/json");
  try {
    const response = await fetch(new URL(`/rest/v1/${path}`, project), {
      method: path === dashboard ? "GET" : "POST", headers,
      body: path === dashboard ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(7000), redirect: "error",
    });
    if (!response.ok) {
      console.error(`LabLoan database operation failed: ${response.status}`);
      return json(502, "LabLoan database operation failed.");
    }
    return new Response(response.body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  } catch {
    return json(502, "Could not reach the LabLoan database.");
  }
});
