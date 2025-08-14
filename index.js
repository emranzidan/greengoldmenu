import express from "express";

const app = express();
app.use(express.json());

// --- ENV (set these later on Render) ---
const REDIS_URL   = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const ADMIN_SECRET = process.env.ADMIN_SECRET || "";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

// --- CORS (very simple) ---
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Admin-Secret");
  if (req.method === "OPTIONS") return res.status(200).end();
  next();
});

// --- helpers to talk to Upstash REST ---
async function redisGet(key) {
  const r = await fetch(`${REDIS_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
  });
  const j = await r.json();
  const raw = j.result ?? null;
  if (raw == null) return null;
  // try JSON parse, else return string
  try { return JSON.parse(raw); } catch { return raw; }
}
async function redisSet(key, value) {
  const val = typeof value === "string" ? value : JSON.stringify(value);
  const r = await fetch(`${REDIS_URL}/set/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({ value: val })
  });
  return r.ok;
}
async function bumpVersion() {
  const cur = Number((await redisGet(VER_KEY)) || 0);
  await redisSet(VER_KEY, String(cur + 1));
  return cur + 1;
}
function requireAdmin(req, res) {
  if (!ADMIN_SECRET || req.headers["x-admin-secret"] !== ADMIN_SECRET) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}
function ok(res, data = {}) { res.setHeader("Cache-Control","no-store"); res.json({ ok: true, ...data }); }
function bad(res, msg="bad_request"){ res.status(400).json({ ok:false, error: msg }); }

// --- keys ---
const SNAP_KEY = "gg:menu:snapshot";
const OVR_KEY  = "gg:menu:overrides";
const ADD_KEY  = "gg:menu:additions";
const VER_KEY  = "gg:menu:version";

// --- routes ---
// health
app.get("/", (req, res)=> ok(res, { service: "gg-menu-api" }));

// GET /api/menu/state
app.get("/api/menu/state", async (req, res) => {
  try{
    const [snapshot, overrides, additions, version] = await Promise.all([
      redisGet(SNAP_KEY),
      redisGet(OVR_KEY),
      redisGet(ADD_KEY),
      redisGet(VER_KEY)
    ]);
    ok(res, {
      snapshot: Array.isArray(snapshot) ? snapshot : [],
      overrides: overrides || { hidden:{}, recommended:{}, price:{} },
      additions: Array.isArray(additions) ? additions : [],
      version: Number(version || 0),
      updatedAt: new Date().toISOString()
    });
  }catch(e){ bad(res, "state_error"); }
});

// GET /api/menu/version
app.get("/api/menu/version", async (req, res) => {
  try{
    const v = Number((await redisGet(VER_KEY)) || 0);
    ok(res, { version: v });
  }catch(e){ bad(res, "version_error"); }
});

// POST /api/menu/overrides  (admin)
app.post("/api/menu/overrides", async (req, res) => {
  if (!requireAdmin(req,res)) return;
  try{
    const body = req.body || {};
    const cur = (await redisGet(OVR_KEY)) || { hidden:{}, recommended:{}, price:{} };
    cur.hidden = cur.hidden || {}; cur.recommended = cur.recommended || {}; cur.price = cur.price || {};

    if (body.id) {
      const id = String(body.id);
      if (typeof body.hidden === "boolean") cur.hidden[id] = !!body.hidden;
      if (typeof body.recommended === "boolean") cur.recommended[id] = !!body.recommended;
      if (body.price !== undefined && body.price !== null && !Number.isNaN(Number(body.price))) {
        cur.price[id] = Number(body.price);
      }
    }
    if (body.hidden && typeof body.hidden === "object") {
      for (const [id,v] of Object.entries(body.hidden)) cur.hidden[id] = !!v;
    }
    if (body.recommended && typeof body.recommended === "object") {
      for (const [id,v] of Object.entries(body.recommended)) cur.recommended[id] = !!v;
    }
    if (body.price && typeof body.price === "object") {
      for (const [id,v] of Object.entries(body.price)) if (!Number.isNaN(Number(v))) cur.price[id] = Number(v);
    }

    await redisSet(OVR_KEY, cur);
    const ver = await bumpVersion();
    ok(res, { version: ver });
  }catch(e){ bad(res, "overrides_error"); }
});

// POST /api/menu/additions  (admin)
app.post("/api/menu/additions", async (req, res) => {
  if (!requireAdmin(req,res)) return;
  try{
    const b = req.body || {};
    const name = String(b.name || "").trim();
    const category = String(b.category || "Uncategorized").trim();
    const price = Number(b.price ?? b?.variants?.[0]?.price ?? 0) || 0;
    const image = String(b.image || "").trim();
    const recommended = !!b.recommended;

    // id
    const slugify = s => (String(s||"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,64) || ("item-"+Math.random().toString(36).slice(2,8)));
    const baseId = b.id ? String(b.id) : slugify(name);

    const adds = (await redisGet(ADD_KEY)) || [];
    const taken = new Set(adds.map(x=>x.id));
    let id = baseId, i=2; while (taken.has(id)) id = `${baseId}-${i++}`;

    const item = { id, name, category, image, recommended, variants:[{ size:"N", price }] };
    adds.push(item);
    await redisSet(ADD_KEY, adds);
    const ver = await bumpVersion();
    ok(res, { version: ver, item });
  }catch(e){ bad(res, "additions_error"); }
});

// POST /api/menu/snapshot  (admin)  — seed/refresh base array
app.post("/api/menu/snapshot", async (req, res) => {
  if (!requireAdmin(req,res)) return;
  try{
    const snapshot = Array.isArray(req.body) ? req.body : (Array.isArray(req.body?.snapshot) ? req.body.snapshot : []);
    if (!Array.isArray(snapshot)) return bad(res, "snapshot_must_be_array");
    await redisSet(SNAP_KEY, snapshot);
    const ver = await bumpVersion();
    ok(res, { version: ver, count: snapshot.length });
  }catch(e){ bad(res, "snapshot_error"); }
});

// start
const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log(`gg-menu-api on :${PORT}`));
