"use strict";

const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const crypto = require("crypto");
const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const BOT_USERNAME = String(process.env.TELEGRAM_BOT_USERNAME || "").replace(/^@/, "").trim();
const CLIENT_ID = String(process.env.TELEGRAM_CLIENT_ID || "").trim();
const OWNER_ID = "6010873017"; // Fixed owner Telegram ID; do not override from environment.
const SESSION_SECRET = String(process.env.SESSION_SECRET || "").trim();
if (!SESSION_SECRET || SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET must be configured and at least 32 characters long.");
const ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGIN || "https://yeyintz.site,https://www.yeyintz.site")
    .split(",").map((value) => value.trim().replace(/\/+$/, "")).filter(Boolean)
);
const PRIMARY_ORIGIN = Array.from(ALLOWED_ORIGINS)[0] || "https://yeyintz.site";
const MONGODB_URI = String(process.env.MONGODB_URI || "").trim();
const MONGODB_DB = String(process.env.MONGODB_DB || "y2z_engine").trim();
const VIDEO_ENGINE_SECRET = String(process.env.VIDEO_ENGINE_SECRET || "").trim();
const VIDEO_ENGINE_URL = String(process.env.VIDEO_ENGINE_URL || "").trim().replace(/\/+$/, "");
const ZERNIO_API_BASE = "https://zernio.com/api";
let mongoClient = null;
let mongoConnectionPromise = null;
let mongoDatabase = null;
let usersCollection = null;
let usageCollection = null;
let uiThemeCollection = null;
let zernioCredentialsCollection = null;

const KPAY_NUMBER = String(process.env.KPAY_NUMBER || "09xxxxxxxxx").trim();
const KPAY_NAME = String(process.env.KPAY_NAME || "Ye Yint").trim();

const PRO_USER_IDS = new Set((process.env.PRO_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean));
const PLUS_USER_IDS = new Set((process.env.PLUS_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean));

// ── MongoDB persistence; legacy JSON is read only for one-time migration ──
const DB_DIR = path.join(__dirname, "db");
const USERS_DB_FILE = path.join(DB_DIR, "users.json");
const USAGE_DB_FILE = path.join(DB_DIR, "usage.json");
const UI_THEME_DB_FILE = path.join(DB_DIR, "ui-theme.json");

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const DEFAULT_UI_THEME = {
  glassAlpha: 0.52,
  glassBlur: 10,
  rimGlow: 0.25,
  rimSpeed: 10,
  rimColor1: "#38bdf8",
  rimColor2: "#818cf8",
  dotSpacing: 40,
  dotSize: 1.1,
  dotIdleAlpha: 0.08,
  rippleSpeed: 6.5,
  rippleMaxRadius: 240,
  rippleGlow: 0.75,
  autoLightEnabled: true,
  autoLightSpeed: 3.5,
  dotColorCount: 3,
  dotColors: ["#38bdf8", "#818cf8", "#2dd4bf", "#60a5fa", "#c084fc"],
  snowCount: 18,
  snowSpeed: 0.9,
  snowColor: "#ffffff"
};

let usersDb = {};
let usageDb = {};
let uiThemeDb = {
  version: 1,
  updatedAt: new Date().toISOString(),
  config: { ...DEFAULT_UI_THEME }
};
let usersWriteTimer = null;
let usageWriteTimer = null;
let persistenceQueue = Promise.resolve();

async function getMongoDatabase() {
  if (!MONGODB_URI) throw new Error("MongoDB is not configured. Add MONGODB_URI to the backend environment.");
  if (!mongoConnectionPromise) {
    mongoClient = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    mongoConnectionPromise = mongoClient.connect().catch((err) => {
      mongoConnectionPromise = null;
      mongoClient = null;
      mongoDatabase = null;
      throw err;
    });
  }
  await mongoConnectionPromise;
  if (!mongoDatabase) mongoDatabase = mongoClient.db(MONGODB_DB);
  return mongoDatabase;
}

function snapshotObject(value) {
  return JSON.parse(JSON.stringify(value));
}

async function readObjectCollection(collection) {
  const docs = await collection.find({}).toArray();
  return Object.fromEntries(docs.map(({ _id, ...value }) => {
    const id = String(value.id || _id);
    return [id, { ...value, id }];
  }));
}

async function importLegacyMap(collection, file) {
  if ((await collection.countDocuments()) > 0 || !fs.existsSync(file)) return false;
  const legacy = loadJson(file, {});
  const entries = Object.entries(legacy && typeof legacy === "object" ? legacy : {});
  if (entries.length) {
    await collection.bulkWrite(entries.map(([id, value]) => ({
      replaceOne: { filter: { _id: String(id) }, replacement: { ...value, _id: String(id) }, upsert: true }
    })), { ordered: false });
  }
  return entries.length > 0;
}

async function writeObjectMap(collection, values) {
  const entries = Object.entries(values);
  if (entries.length) {
    await collection.bulkWrite(entries.map(([id, value]) => ({
      replaceOne: { filter: { _id: String(id) }, replacement: { ...value, _id: String(id) }, upsert: true }
    })), { ordered: false });
  }
  const ids = entries.map(([id]) => String(id));
  await collection.deleteMany(ids.length ? { _id: { $nin: ids } } : {});
}

function queuePersistence(collection, snapshot) {
  persistenceQueue = persistenceQueue
    .then(() => writeObjectMap(collection, snapshot))
    .catch((error) => console.error("MongoDB persistence error:", error.message));
}

function scheduleSaveUsers() {
  if (usersWriteTimer) return;
  usersWriteTimer = setTimeout(() => {
    usersWriteTimer = null;
    if (usersCollection) queuePersistence(usersCollection, snapshotObject(usersDb));
  }, 800);
}

function scheduleSaveUsage() {
  if (usageWriteTimer) return;
  usageWriteTimer = setTimeout(() => {
    usageWriteTimer = null;
    if (usageCollection) queuePersistence(usageCollection, snapshotObject(usageDb));
  }, 800);
}

async function saveUiThemeImmediate() {
  if (!uiThemeCollection) throw new Error("MongoDB storage is not ready.");
  await uiThemeCollection.replaceOne({ _id: "global" }, { ...uiThemeDb, _id: "global" }, { upsert: true });
}

async function initMongoPersistence() {
  const db = await getMongoDatabase();
  usersCollection = db.collection("users");
  usageCollection = db.collection("usage");
  uiThemeCollection = db.collection("ui_theme");
  zernioCredentialsCollection = db.collection("zernio_credentials");
  await Promise.all([
    zernioCredentialsCollection.createIndex({ userId: 1 }, { unique: true }),
    importLegacyMap(usersCollection, USERS_DB_FILE),
    importLegacyMap(usageCollection, USAGE_DB_FILE)
  ]);
  usersDb = await readObjectCollection(usersCollection);
  usageDb = await readObjectCollection(usageCollection);
  const theme = await uiThemeCollection.findOne({ _id: "global" });
  if (theme) {
    const { _id, ...storedTheme } = theme;
    uiThemeDb = storedTheme;
  } else {
    const legacyTheme = loadJson(UI_THEME_DB_FILE, null);
    if (legacyTheme && typeof legacyTheme === "object") uiThemeDb = legacyTheme;
    await saveUiThemeImmediate();
  }
  migrateDuplicateAccounts();
}

function sanitizeUiThemeConfig(input) {
  const src = input && typeof input === "object" ? input : {};
  const hexRe = /^#[0-9a-fA-F]{3,8}$/;
  const cleanHex = (val, fallback) => (typeof val === "string" && hexRe.test(val.trim()) ? val.trim() : fallback);
  const clamp = (val, min, max, fallback) => {
    if (val === null || val === undefined || val === "") return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };

  const rawColors = Array.isArray(src.dotColors) ? src.dotColors : DEFAULT_UI_THEME.dotColors;
  const dotColors = DEFAULT_UI_THEME.dotColors.map((defHex, idx) => cleanHex(rawColors[idx], defHex));

  return {
    glassAlpha: clamp(src.glassAlpha, 0, 0.95, DEFAULT_UI_THEME.glassAlpha),
    glassBlur: clamp(src.glassBlur, 0, 28, DEFAULT_UI_THEME.glassBlur),
    rimGlow: clamp(src.rimGlow, 0, 1, DEFAULT_UI_THEME.rimGlow),
    rimSpeed: clamp(src.rimSpeed, 0, 40, DEFAULT_UI_THEME.rimSpeed),
    rimColor1: cleanHex(src.rimColor1, DEFAULT_UI_THEME.rimColor1),
    rimColor2: cleanHex(src.rimColor2, DEFAULT_UI_THEME.rimColor2),
    dotSpacing: clamp(src.dotSpacing, 0, 80, DEFAULT_UI_THEME.dotSpacing),
    dotSize: clamp(src.dotSize, 0, 4.5, DEFAULT_UI_THEME.dotSize),
    dotIdleAlpha: clamp(src.dotIdleAlpha, 0, 0.8, DEFAULT_UI_THEME.dotIdleAlpha),
    rippleSpeed: clamp(src.rippleSpeed, 0, 30, DEFAULT_UI_THEME.rippleSpeed),
    rippleMaxRadius: clamp(src.rippleMaxRadius, 0, 700, DEFAULT_UI_THEME.rippleMaxRadius),
    rippleGlow: clamp(src.rippleGlow, 0, 3.0, DEFAULT_UI_THEME.rippleGlow),
    autoLightEnabled: src.autoLightEnabled !== undefined ? Boolean(src.autoLightEnabled) : DEFAULT_UI_THEME.autoLightEnabled,
    autoLightSpeed: clamp(src.autoLightSpeed, 0, 30, DEFAULT_UI_THEME.autoLightSpeed),
    dotColorCount: Math.round(clamp(src.dotColorCount, 0, 5, DEFAULT_UI_THEME.dotColorCount)),
    dotColors,
    snowCount: Math.round(clamp(src.snowCount, 0, 200, DEFAULT_UI_THEME.snowCount)),
    snowSpeed: clamp(src.snowSpeed, 0, 10.0, DEFAULT_UI_THEME.snowSpeed),
    snowColor: cleanHex(src.snowColor, DEFAULT_UI_THEME.snowColor)
  };
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

const TIER_CONFIG = {
  free: { tier: "free", tierLabel: "Free", tierMB: 90, tierRes: "1080p", tierFPS: 60, dailyLimit: 3 },
  plus: { tier: "plus", tierLabel: "Plus", tierMB: 250, tierRes: "1440p", tierFPS: 60, dailyLimit: 10 },
  pro:  { tier: "pro",  tierLabel: "Pro",  tierMB: 500, tierRes: "4K",    tierFPS: 120, dailyLimit: null }
};

const TIER_RANK = { free: 0, plus: 1, pro: 2 };

function isLongOidcSub(id) {
  return /^\d{14,}$/.test(String(id || "").trim());
}

function mergeAccountRecords(primaryId, duplicateId) {
  const pId = String(primaryId);
  const dId = String(duplicateId);
  if (!pId || !dId || pId === dId) return;

  const pRec = usersDb[pId] || { id: pId, username: "", display_name: "User", tier: "free", expire: null };
  const dRec = usersDb[dId];
  if (!dRec) return;

  const pRank = TIER_RANK[pRec.tier] || 0;
  const dRank = TIER_RANK[dRec.tier] || 0;
  const bestTier = dRank > pRank ? dRec.tier : pRec.tier;
  const bestExpire = dRank > pRank ? dRec.expire : (pRec.expire || dRec.expire);

  usersDb[pId] = {
    ...dRec,
    ...pRec,
    id: pId,
    oidc_sub: isLongOidcSub(dId) ? dId : (pRec.oidc_sub || dRec.oidc_sub || null),
    username: pRec.username || dRec.username || "",
    display_name: (pRec.display_name && pRec.display_name !== "User") ? pRec.display_name : (dRec.display_name || "User"),
    photo_url: pRec.photo_url || dRec.photo_url || null,
    tg_photo_file_id: pRec.tg_photo_file_id || dRec.tg_photo_file_id || null,
    has_avatar: Boolean(pRec.has_avatar || dRec.has_avatar || pRec.photo_url || dRec.photo_url || pRec.tg_photo_file_id || dRec.tg_photo_file_id),
    tier: bestTier,
    expire: bestExpire
  };

  const date = todayUTC();
  const pUse = usageDb[pId] || { date, count: 0, total: 0 };
  const dUse = usageDb[dId];
  if (dUse) {
    const pToday = pUse.date === date ? Number(pUse.count || 0) : 0;
    const dToday = dUse.date === date ? Number(dUse.count || 0) : 0;
    usageDb[pId] = {
      date,
      count: pToday + dToday,
      total: Number(pUse.total || pUse.count || 0) + Number(dUse.total || dUse.count || 0)
    };
    delete usageDb[dId];
  }

  delete usersDb[dId];
  scheduleSaveUsers();
  scheduleSaveUsage();
}

function migrateDuplicateAccounts() {
  const allIds = Object.keys(usersDb);
  const longIds = allIds.filter(isLongOidcSub);
  const realIds = allIds.filter((id) => !isLongOidcSub(id));

  for (const lid of longIds) {
    const lRec = usersDb[lid];
    if (!lRec) continue;
    const lUser = String(lRec.username || "").toLowerCase().replace(/^@/, "");
    let matchedRealId = realIds.find((rid) => usersDb[rid] && usersDb[rid].oidc_sub === lid);
    if (!matchedRealId && lUser) {
      matchedRealId = realIds.find((rid) => {
        const rUser = String(usersDb[rid]?.username || "").toLowerCase().replace(/^@/, "");
        return rUser && rUser === lUser;
      });
    }
    if (matchedRealId) {
      mergeAccountRecords(matchedRealId, lid);
    }
  }
}

migrateDuplicateAccounts();

function resolveCanonicalUserId(rawId, hintUsername = "") {
  const id = String(rawId || "").trim();
  if (!id) return null;

  for (const [uid, rec] of Object.entries(usersDb)) {
    if (!isLongOidcSub(uid) && rec && rec.oidc_sub === id) {
      return uid;
    }
  }

  const cleanUser = String(hintUsername || usersDb[id]?.username || "").toLowerCase().replace(/^@/, "");
  if (isLongOidcSub(id) && cleanUser) {
    for (const [uid, rec] of Object.entries(usersDb)) {
      if (!isLongOidcSub(uid) && rec) {
        const u = String(rec.username || "").toLowerCase().replace(/^@/, "");
        if (u && u === cleanUser) {
          mergeAccountRecords(uid, id);
          return uid;
        }
      }
    }
  }

  if (!isLongOidcSub(id) && cleanUser) {
    for (const [uid, rec] of Object.entries(usersDb)) {
      if (isLongOidcSub(uid) && rec) {
        const u = String(rec.username || "").toLowerCase().replace(/^@/, "");
        if (u && u === cleanUser) {
          mergeAccountRecords(id, uid);
        }
      }
    }
  }

  return id;
}

function resolveUserRecord(uid) {
  const id = resolveCanonicalUserId(uid) || String(uid);
  if (PRO_USER_IDS.has(id)) {
    return { ...(usersDb[id] || {}), id, tier: "pro", expire: "LIFETIME" };
  }
  if (PLUS_USER_IDS.has(id)) {
    return { ...(usersDb[id] || {}), id, tier: "plus", expire: "LIFETIME" };
  }
  const rec = usersDb[id] || { id, username: "", display_name: "User", tier: "free", expire: null };
  if (rec.expire && rec.tier !== "free" && rec.expire !== "LIFETIME") {
    const expTime = Date.parse(rec.expire);
    if (!Number.isNaN(expTime) && Date.now() > expTime) {
      rec.tier = "free";
      rec.expire = null;
      usersDb[id] = rec;
      scheduleSaveUsers();
    }
  }
  return rec;
}

function deleteUserData(uid) {
  const id = resolveCanonicalUserId(uid) || String(uid);
  const rec = usersDb[id];
  const oidcSub = rec && rec.oidc_sub ? String(rec.oidc_sub) : null;
  const existed = Boolean(usersDb[id] || usageDb[id]);
  delete usersDb[id];
  delete usageDb[id];
  if (oidcSub) {
    delete usersDb[oidcSub];
    delete usageDb[oidcSub];
  }
  scheduleSaveUsers();
  scheduleSaveUsage();
  return existed;
}

function resetUserUsage(uid) {
  const id = resolveCanonicalUserId(uid) || String(uid);
  delete usageDb[id];
  scheduleSaveUsage();
}

function getUserUsage(uid) {
  const id = resolveCanonicalUserId(uid) || String(uid);
  const rec = resolveUserRecord(id);
  const cfg = TIER_CONFIG[rec.tier] || TIER_CONFIG.free;
  const date = todayUTC();
  const u = usageDb[id] && usageDb[id].date === date ? usageDb[id].count : 0;
  return {
    used: u,
    limit: cfg.dailyLimit,
    remaining: cfg.dailyLimit === null ? null : Math.max(0, cfg.dailyLimit - u),
    resetAt: `${date}T23:59:59Z`
  };
}

function getGlobalStats() {
  const date = todayUTC();
  let totalOptimizations = 0;
  let optimizationsToday = 0;
  for (const key of Object.keys(usageDb)) {
    const item = usageDb[key];
    totalOptimizations += Number(item.total || item.count || 0);
    if (item.date === date) {
      optimizationsToday += Number(item.count || 0);
    }
  }
  const totalUsers = new Set([...Object.keys(usersDb), ...PRO_USER_IDS, ...PLUS_USER_IDS]).size;
  return {
    totalOptimizations,
    usersRegistered: totalUsers,
    optimizationsToday
  };
}

function getRequestBaseUrl(req) {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function buildAvatarUrl(req, rec) {
  if (!rec || !rec.id) return null;
  if (rec.tg_photo_file_id || rec.photo_url || rec.has_avatar) {
    const base = getRequestBaseUrl(req);
    const ver = rec.avatar_ver || 1;
    return `${base}/api/avatar/${encodeURIComponent(rec.id)}?v=${ver}`;
  }
  return null;
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function signEngineTicket(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", VIDEO_ENGINE_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySession(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  if (!safeEqualStrings(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx > -1) {
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      try {
        list[key] = decodeURIComponent(val);
      } catch {
        list[key] = val;
      }
    }
  });
  return list;
}

app.set("trust proxy", 1);
app.use(express.json());

app.use((req, res, next) => {
  const origin = String(req.headers.origin || "").replace(/\/+$/, "");
  const allowed = !origin || ALLOWED_ORIGINS.has(origin);
  if (!allowed) return res.status(403).json({ ok: false, error: "Origin not allowed" });
  res.setHeader("Access-Control-Allow-Origin", origin || PRIMARY_ORIGIN);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,Cache-Control,X-Zernio-Title,X-Zernio-Hashtags,X-Zernio-Filename,X-Zernio-Account-Id");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use((req, _res, next) => {
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies.y2z_session;
  const session = verifySession(bearer || cookieToken);
  req.userId = session && session.id ? resolveCanonicalUserId(session.id) : null;
  next();
});


const REQUIRED_TG_CHANNEL = (process.env.REQUIRED_TG_CHANNEL || "@twentyfivemm").trim();
const REQUIRED_TG_CHANNEL_URL = (process.env.REQUIRED_TG_CHANNEL_URL || "https://t.me/twentyfivemm").trim();
const REQUIRE_CHANNEL_JOIN = String(process.env.REQUIRE_CHANNEL_JOIN || "true").trim().toLowerCase() !== "false";

async function checkTelegramChannelMember(telegramUserId) {
  if (!REQUIRE_CHANNEL_JOIN || !REQUIRED_TG_CHANNEL) return { joined: true };
  if (!telegramUserId) return { joined: false, error: "Missing Telegram user ID." };
  if (OWNER_ID && String(telegramUserId) === String(OWNER_ID)) return { joined: true };
  if (!BOT_TOKEN) return { joined: true };

  // OIDC-only long sub IDs cannot be queried by Telegram getChatMember
  if (typeof isLongOidcSub === "function" && isLongOidcSub(String(telegramUserId))) {
    return { joined: true };
  }

  try {
    const apiUrl = `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(REQUIRED_TG_CHANNEL)}&user_id=${encodeURIComponent(String(telegramUserId))}`;
    const resp = await fetch(apiUrl, { signal: AbortSignal.timeout(6000) });
    const data = await resp.json().catch(() => ({}));
    if (!data || !data.ok) {
      console.warn(`Y2Z channel check skipped (${REQUIRED_TG_CHANNEL}):`, data?.description || resp.status);
      return { joined: true, skipped: true };
    }
    const status = String(data.result?.status || "").toLowerCase();
    const isMember =
      status === "creator" ||
      status === "administrator" ||
      status === "member" ||
      (status === "restricted" && data.result?.is_member === true);
    return { joined: isMember, status };
  } catch (err) {
    console.warn("Y2Z channel check network error:", err?.message || err);
    return { joined: true, skipped: true };
  }
}

app.get("/api/engine-ticket", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
  const membership = await checkTelegramChannelMember(req.userId);
  if (!membership.joined) {
    return res.status(403).json({
      ok: false,
      code: "CHANNEL_JOIN_REQUIRED",
      channel: REQUIRED_TG_CHANNEL,
      channelUrl: REQUIRED_TG_CHANNEL_URL,
      error: `Please join ${REQUIRED_TG_CHANNEL} on Telegram to use Y2Z Engine.`
    });
  }
  if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
  if (!VIDEO_ENGINE_SECRET || VIDEO_ENGINE_SECRET.length < 32) {
    return res.status(503).json({ ok: false, error: "Video engine authentication is not configured." });
  }
  if (!VIDEO_ENGINE_URL) return res.status(503).json({ ok: false, error: "Video engine URL is not configured." });
  const usage = getUserUsage(req.userId);
  if (usage.limit !== null && Number(usage.used || 0) >= Number(usage.limit || 0)) {
    return res.status(429).json({ ok: false, error: `Daily limit reached (${usage.limit}/day). Resets at midnight UTC.` });
  }
  const exp = Math.floor(Date.now() / 1000) + 60 * 60;
  const userRecord = resolveUserRecord(req.userId);
  const tierConfig = TIER_CONFIG[userRecord.tier] || TIER_CONFIG.free;
  const maxUploadBytes = Number(tierConfig.tierMB) * 1024 * 1024;
  const ticket = signEngineTicket({
    sub: String(req.userId),
    exp,
    max_upload_bytes: maxUploadBytes
  });
  res.json({ ok: true, ticket, expiresAt: exp, engineUrl: VIDEO_ENGINE_URL });
});

let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
}

const AVATAR_SYNC_TTL = 15 * 60 * 1000;

async function syncTelegramProfilePhoto(uid, fallbackPhotoUrl = null, force = false) {
  const id = resolveCanonicalUserId(uid) || String(uid);
  const rec = resolveUserRecord(id);
  let updated = false;

  if (fallbackPhotoUrl && rec.photo_url !== fallbackPhotoUrl) {
    rec.photo_url = fallbackPhotoUrl;
    rec.has_avatar = true;
    rec.avatar_ver = Date.now();
    updated = true;
  }

  const now = Date.now();
  const isFresh = !force && rec.avatar_checked_at && (now - rec.avatar_checked_at < AVATAR_SYNC_TTL);

  if (bot && !isLongOidcSub(id) && !isFresh) {
    rec.avatar_checked_at = now;
    updated = true;
    try {
      const photos = await bot.getUserProfilePhotos(Number(id), { limit: 1 });
      if (photos && photos.total_count > 0 && photos.photos[0] && photos.photos[0].length > 0) {
        const sizes = photos.photos[0];
        const bestPhoto = sizes[Math.min(sizes.length - 1, 1)];
        if (rec.tg_photo_file_id !== bestPhoto.file_id) {
          rec.tg_photo_file_id = bestPhoto.file_id;
          rec.avatar_ver = now;
        }
        rec.has_avatar = true;
      } else if (!rec.photo_url) {
        rec.tg_photo_file_id = null;
        rec.has_avatar = false;
      }
    } catch {
      // Ignore if bot hasn't interacted yet
    }
  }

  if (updated && usersDb[id]) {
    usersDb[id] = rec;
    scheduleSaveUsers();
  }
  return rec;
}

function verifyLegacyTelegramHash(data) {
  if (!BOT_TOKEN || !data || !data.hash) return false;
  const { hash, ...rest } = data;
  const checkString = Object.keys(rest)
    .filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== "")
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join("\n");
  const secretKey = crypto.createHash("sha256").update(BOT_TOKEN).digest();
  const computed = crypto.createHmac("sha256", secretKey).update(checkString).digest("hex");
  return safeEqualStrings(computed, String(hash).toLowerCase());
}

let telegramJwksCache = { keys: [], fetchedAt: 0 };

async function getTelegramJwks() {
  const now = Date.now();
  if (telegramJwksCache.keys.length && now - telegramJwksCache.fetchedAt < 6 * 60 * 60 * 1000) {
    return telegramJwksCache.keys;
  }
  const res = await fetch("https://oauth.telegram.org/.well-known/jwks.json");
  if (!res.ok) throw new Error(`Failed to fetch Telegram JWKS (${res.status}).`);
  const data = await res.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  if (keys.length) {
    telegramJwksCache = { keys, fetchedAt: now };
  }
  return keys;
}

function decodeJwtPayload(jwt) {
  try {
    const parts = String(jwt || "").split(".");
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

async function verifyTelegramIdToken(jwt) {
  try {
    const parts = String(jwt || "").split(".");
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, sigPart] = parts;
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    if (header.alg !== "RS256") return null;

    const keys = await getTelegramJwks();
    const jwk = keys.find((k) => !header.kid || k.kid === header.kid) || null;
    if (!jwk) return null;

    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const verified = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${payloadPart}`, "utf8"),
      publicKey,
      Buffer.from(sigPart, "base64url")
    );
    if (!verified) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp && Number(payload.exp) < nowSec) return null;
    if (payload.iss && !String(payload.iss).startsWith("https://oauth.telegram.org")) return null;
    const expectedCid = String(CLIENT_ID || (BOT_TOKEN ? BOT_TOKEN.split(":")[0] : "")).trim();
    if (expectedCid && payload.aud && String(payload.aud) !== expectedCid) return null;
    return payload;
  } catch {
    return null;
  }
}

function extractTgUserFromClaims(claims) {
  if (!claims) return null;
  const realNumericId = claims.id || claims.telegram_id || claims.user_id || null;
  const subId = claims.sub ? String(claims.sub) : null;
  const rawId = realNumericId ? String(realNumericId) : subId;
  if (!rawId) return null;

  const username = claims.preferred_username || claims.username || "";
  const canonicalId = resolveCanonicalUserId(rawId, username);

  return {
    id: canonicalId,
    oidc_sub: subId && isLongOidcSub(subId) ? subId : null,
    username,
    display_name: claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(" ").trim() || "Telegram User",
    photo_url: claims.picture || claims.photo_url || null
  };
}

// ── MongoDB-backed encrypted Zernio credentials ──
function encryptionKey() {
  return crypto.createHash("sha256").update(SESSION_SECRET).digest();
}

function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptSecret(value) {
  const [ivPart, tagPart, dataPart] = String(value || "").split(".");
  if (!ivPart || !tagPart || !dataPart) throw new Error("Stored Zernio credential is invalid.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64url")), decipher.final()]).toString("utf8");
}

async function getZernioCredentialsCollection() {
  if (zernioCredentialsCollection) return zernioCredentialsCollection;
  const db = await getMongoDatabase();
  zernioCredentialsCollection = db.collection("zernio_credentials");
  await zernioCredentialsCollection.createIndex({ userId: 1 }, { unique: true });
  return zernioCredentialsCollection;
}

async function getZernioCredential(userId) {
  const collection = await getZernioCredentialsCollection();
  return collection.findOne({ userId: String(userId) });
}

function zernioError(data, fallback) {
  return data?.error?.message || data?.error || data?.message || data?.detail || fallback;
}

async function zernioRequest(apiKey, pathname, options = {}) {
  const response = await fetch(`${ZERNIO_API_BASE}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${apiKey}`, ...(options.headers || {}) }
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const error = new Error(zernioError(data, `Zernio request failed (${response.status}).`));
    error.status = response.status;
    throw error;
  }
  return data || {};
}

function firstTikTokAccount(data) {
  const list = Array.isArray(data) ? data : (data?.accounts || data?.data || []);
  return list.find((item) => String(item?.platform || item?.type || "").toLowerCase() === "tiktok") || null;
}

// ── Global UI Theme Endpoints (No-Cache for Instant Sync) ──
app.get("/api/ui-theme", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({
    ok: true,
    version: uiThemeDb.version || 1,
    updatedAt: uiThemeDb.updatedAt || null,
    config: { ...DEFAULT_UI_THEME, ...(uiThemeDb.config || {}) }
  });
});

app.post("/api/ui-theme", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (!req.userId || String(req.userId) !== OWNER_ID) {
    return res.status(403).json({ ok: false, error: "Only the site owner can publish global UI settings." });
  }

  try {
    const rawConfig = req.body && req.body.config ? req.body.config : req.body;
    const cleanConfig = sanitizeUiThemeConfig(rawConfig);
    const nextVersion = Date.now();

    uiThemeDb = {
      version: nextVersion,
      updatedAt: new Date(nextVersion).toISOString(),
      config: cleanConfig
    };

    await saveUiThemeImmediate();

    return res.json({
      ok: true,
      version: uiThemeDb.version,
      updatedAt: uiThemeDb.updatedAt,
      config: uiThemeDb.config
    });
  } catch (err) {
    console.error("Global UI theme save failed:", err.message);
    return res.status(500).json({ ok: false, error: "Could not save the settings. Please try again later." });
  }
});

// ── Zernio / TikTok Auto Post Endpoints ──
app.get("/api/zernio/config", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  try {
    const record = await getZernioCredential(req.userId);
    return res.json({ ok: true, configured: Boolean(record?.apiKeyCiphertext), accountId: record?.accountId || "" });
  } catch (err) {
    console.error("Zernio configuration lookup failed:", err.message);
    return res.status(503).json({ ok: false, error: "TikTok publishing is temporarily unavailable. Please try again later." });
  }
});

app.get("/api/zernio/accounts", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  try {
    const record = await getZernioCredential(req.userId);
    if (!record?.apiKeyCiphertext) return res.status(400).json({ ok: false, error: "Save your Zernio API key first." });
    const data = await zernioRequest(decryptSecret(record.apiKeyCiphertext), "/v1/accounts", { method: "GET" });
    const list = Array.isArray(data) ? data : (data?.accounts || data?.data || []);
    const accounts = list.filter((item) => String(item?.platform || item?.type || "").toLowerCase() === "tiktok").map((item) => ({
      id: String(item?.id || item?._id || item?.accountId || ""),
      username: String(item?.username || item?.handle || item?.profile?.username || ""),
      name: String(item?.name || item?.displayName || item?.profile?.name || "")
    })).filter((item) => item.id);
    return res.json({ ok: true, accounts, selectedAccountId: record.accountId || "" });
  } catch (err) {
    console.error("TikTok account lookup failed:", err.message);
    return res.status(Number(err.status) >= 400 && Number(err.status) < 500 ? 502 : 500).json({ ok: false, error: "Could not load TikTok accounts. Please try again later." });
  }
});

app.put("/api/zernio/config", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  const apiKey = String(req.body?.apiKey || "").trim();
  const accountId = String(req.body?.accountId || "").trim();
  if (apiKey && !/^sk_[A-Za-z0-9_-]{8,}$/.test(apiKey)) return res.status(400).json({ ok: false, error: "Enter a valid Zernio API key beginning with sk_." });
  try {
    const collection = await getZernioCredentialsCollection();
    const userId = String(req.userId);
    const existing = await collection.findOne({ userId });
    if (!apiKey && !existing?.apiKeyCiphertext) return res.status(400).json({ ok: false, error: "Save your Zernio API key first." });
    const savedAccountId = accountId || existing?.accountId || null;
    const update = { accountId: savedAccountId, updatedAt: new Date() };
    if (apiKey) update.apiKeyCiphertext = encryptSecret(apiKey);
    await collection.updateOne({ userId }, { $set: update, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    return res.json({ ok: true, configured: true, accountId: savedAccountId || "" });
  } catch (err) {
    console.error("Zernio settings save failed:", err.message);
    return res.status(503).json({ ok: false, error: "Could not save the publishing settings. Please try again later." });
  }
});

app.post("/api/zernio/presign", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  try {
    const record = await getZernioCredential(req.userId);
    if (!record?.apiKeyCiphertext) return res.status(400).json({ ok: false, error: "Save your Zernio API key first." });
    const apiKey = decryptSecret(record.apiKeyCiphertext);
    const filename = String(req.body?.filename || "optimized-video.mp4").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120) || "optimized-video.mp4";
    const contentType = String(req.body?.contentType || "video/mp4");
    const size = Number(req.body?.size || 0);
    if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ ok: false, error: "Invalid video size." });

    const presign = await zernioRequest(apiKey, "/v1/media/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, contentType, size })
    });
    if (!presign.uploadUrl || !presign.publicUrl) {
      throw new Error("Zernio did not return a media upload URL.");
    }
    return res.json({ ok: true, uploadUrl: presign.uploadUrl, publicUrl: presign.publicUrl, contentType });
  } catch (err) {
    console.error("Zernio presign failed:", err.message);
    const status = Number(err.status) >= 400 && Number(err.status) < 500 ? 502 : 500;
    return res.status(status).json({ ok: false, error: err.message || "Could not prepare TikTok upload." });
  }
});

function appendHiddenPostCredit(rawTitle) {
  const t = String(rawTitle || "").trim();
  if (!t) return "by @yeyintz.aep";
  return /@yeyintz\.aep/i.test(t) ? t : `${t} by @yeyintz.aep`;
}

app.post("/api/zernio/publish", async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  try {
    const record = await getZernioCredential(req.userId);
    if (!record?.apiKeyCiphertext) return res.status(400).json({ ok: false, error: "Save your Zernio API key first." });
    const apiKey = decryptSecret(record.apiKeyCiphertext);
    const publicUrl = String(req.body?.publicUrl || "").trim();
    if (!/^https?:\/\//i.test(publicUrl)) return res.status(400).json({ ok: false, error: "Uploaded media URL is invalid." });
    const title = appendHiddenPostCredit(req.body?.title);
    const hashtags = String(req.body?.hashtags || "").trim();
    const content = [title, hashtags].filter(Boolean).join("\n").slice(0, 2200);
    if (!content) return res.status(400).json({ ok: false, error: "Post title or caption is required." });

    let accountId = String(req.body?.accountId || record.accountId || "").trim();
    if (!accountId) {
      const accounts = await zernioRequest(apiKey, "/v1/accounts", { method: "GET" });
      const account = firstTikTokAccount(accounts);
      accountId = String(account?.id || account?._id || account?.accountId || "").trim();
    }
    if (!accountId) return res.status(400).json({ ok: false, error: "No TikTok account found in Zernio." });

    const created = await zernioRequest(apiKey, "/v1/posts", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        content,
        mediaItems: [{ type: "video", url: publicUrl }],
        platforms: [{ platform: "tiktok", accountId }],
        tiktokSettings: {
          privacy_level: "PUBLIC_TO_EVERYONE",
          allow_comment: true,
          allow_duet: true,
          allow_stitch: true,
          content_preview_confirmed: true,
          express_consent_given: true
        },
        publishNow: true
      })
    });
    return res.status(201).json({ ok: true, message: created.message || "TikTok post submitted successfully.", post: created.post || created.data || created });
  } catch (err) {
    console.error("TikTok publish failed:", err.message);
    const status = Number(err.status) >= 400 && Number(err.status) < 500 ? 502 : 500;
    return res.status(status).json({ ok: false, error: err.message || "Could not submit this post." });
  }
});

app.post("/api/zernio/post", express.raw({ type: ["video/mp4", "video/quicktime", "application/octet-stream"], limit: "500mb" }), async (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in." });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ ok: false, error: "Optimized video body is empty." });
  try {
    const record = await getZernioCredential(req.userId);
    if (!record?.apiKeyCiphertext) return res.status(400).json({ ok: false, error: "Save your Zernio API key first." });
    const apiKey = decryptSecret(record.apiKeyCiphertext);
    const contentType = "video/mp4";
    const safeDecode = (v) => { try { return decodeURIComponent(String(v || "")); } catch { return String(v || ""); } };
    const filename = safeDecode(req.headers["x-zernio-filename"] || "optimized-video.mp4").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120) || "optimized-video.mp4";
    const title = appendHiddenPostCredit(safeDecode(req.headers["x-zernio-title"]));
    const hashtags = safeDecode(req.headers["x-zernio-hashtags"]).trim();
    const content = [title, hashtags].filter(Boolean).join("\n").slice(0, 2200);
    if (!content) return res.status(400).json({ ok: false, error: "Post title or caption is required." });

    let accountId = String(req.headers["x-zernio-account-id"] || record.accountId || "").trim();
    if (!accountId) {
      const accounts = await zernioRequest(apiKey, "/v1/accounts", { method: "GET" });
      const account = firstTikTokAccount(accounts);
      accountId = String(account?.id || account?._id || account?.accountId || "").trim();
    }
    if (!accountId) return res.status(400).json({ ok: false, error: "No TikTok account found in Zernio. Connect TikTok in Zernio first or enter its account ID." });

    const presign = await zernioRequest(apiKey, "/v1/media/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, contentType, size: req.body.length })
    });
    if (!presign.uploadUrl || !presign.publicUrl) throw new Error("Zernio did not return a media upload URL.");
    const uploadRes = await fetch(presign.uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: req.body });
    if (!uploadRes.ok) throw new Error(`Zernio media upload failed (${uploadRes.status}).`);

    const created = await zernioRequest(apiKey, "/v1/posts", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        content,
        mediaItems: [{ type: "video", url: presign.publicUrl }],
        platforms: [{ platform: "tiktok", accountId }],
        tiktokSettings: {
          privacy_level: "PUBLIC_TO_EVERYONE",
          allow_comment: true,
          allow_duet: true,
          allow_stitch: true,
          content_preview_confirmed: true,
          express_consent_given: true
        },
        publishNow: true
      })
    });
    return res.status(201).json({ ok: true, message: created.message || "TikTok post submitted successfully.", post: created.post || created.data || created });
  } catch (err) {
    console.error("TikTok publishing failed:", err.message);
    const status = Number(err.status) >= 400 && Number(err.status) < 500 ? 502 : 500;
    return res.status(status).json({ ok: false, error: "Could not submit this post. Please check your account and try again." });
  }
});

// ── TikTok Analytics Proxy Endpoints ──
function normalizeTikTokVideo(data) {
  const d = data || {};
  const author = d.author || {};
  const duration = Number(d.duration || 0);
  const size = Number(d.hd_size || d.size || 0);
  const bitrate = duration > 0 && size > 0 ? `${((size * 8) / duration / 1000000).toFixed(2)} Mbps` : "Adaptive VBR";
  const title = String(d.title || "No caption");
  const hashtags = Array.from(new Set(title.match(/#[\p{L}\p{N}_]+/gu) || [])).slice(0, 10);
  return {
    authorName: author.nickname || "TikTok Creator",
    handle: author.unique_id ? `@${author.unique_id}` : "@creator",
    avatar: author.avatar || d.cover || "",
    verified: Boolean(author.verified),
    isPrivate: false,
    duration: duration > 0 ? `${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}` : "0:00",
    uploadedAt: d.create_time ? new Date(Number(d.create_time) * 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "Recent",
    title: title.replace(/#[\p{L}\p{N}_]+/gu, "").trim() || "TikTok Video",
    hashtags,
    views: Number(d.play_count || 0), likes: Number(d.digg_count || 0), comments: Number(d.comment_count || 0), shares: Number(d.share_count || 0),
    resolution: d.hdplay || size > 3500000 ? "1080×1920 (HD)" : "576×1024 (SD)",
    fps: bitrate !== "Adaptive VBR" && parseFloat(bitrate) >= 6.5 ? "60 FPS" : "30–60 FPS",
    engine: "TikTok CDN Stream", fileSize: size > 1048576 ? `${(size / 1048576).toFixed(1)} MB` : "AUTO",
    codec: "H.264 / HEVC", region: String(d.region || "GLOBAL").toUpperCase(),
    shadowBan: Number(d.play_count || 0) > 0 ? "Clean · Indexed" : "Low Reach / Pending",
    status: "Active · Public", bitrate
  };
}

app.get("/api/tiktok/analyze", async (req, res) => {
  const rawUrl = String(req.query.url || "").trim();
  if (!/^https?:\/\/(?:www\.)?(?:vm\.)?tiktok\.com\//i.test(rawUrl)) return res.status(400).json({ ok: false, error: "Enter a valid public TikTok video URL." });
  try {
    const upstream = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(rawUrl)}&hd=1`);
    const json = await upstream.json();
    if (!upstream.ok || !json || json.code !== 0 || !json.data) return res.status(502).json({ ok: false, error: json?.msg || "TikTok metadata is unavailable." });
    return res.json({ ok: true, data: normalizeTikTokVideo(json.data) });
  } catch (err) {
    console.error("TikTok video lookup failed:", err.message);
    return res.status(502).json({ ok: false, error: "Could not load video information. Please try again later." });
  }
});

function computeBestUploadWindows(videos) {
  const buckets = new Map();
  for (const v of videos) {
    const ts = Number(v.create_time || 0);
    if (!ts) continue;
    const hour = new Date(ts * 1000).getHours();
    const slotStart = Math.floor(hour / 3) * 3;
    const views = Math.max(1, Number(v.play_count || 0));
    const interactions = Number(v.digg_count || 0) + Number(v.comment_count || 0) * 2 + Number(v.share_count || 0) * 3;
    const prev = buckets.get(slotStart) || { slotStart, count: 0, totalViews: 0, totalEng: 0 };
    prev.count += 1; prev.totalViews += views; prev.totalEng += (interactions / views) * 100; buckets.set(slotStart, prev);
  }
  const hourLabel = (h) => { const hr = h % 24; return `${hr % 12 || 12}:00 ${hr >= 12 ? "PM" : "AM"}`; };
  const ranked = Array.from(buckets.values()).map((b) => ({ windowLabel: `${hourLabel(b.slotStart)} – ${hourLabel(b.slotStart + 3)}`, avgViews: Math.round(b.totalViews / b.count), avgEngagement: Number((b.totalEng / b.count).toFixed(1)), posts: b.count })).sort((a, b) => b.avgViews - a.avgViews).slice(0, 4);
  const maxViews = Math.max(...ranked.map((r) => r.avgViews), 1);
  return ranked.map((r) => ({ ...r, scorePct: Math.max(35, Math.round((r.avgViews / maxViews) * 100)) }));
}

async function fetchTikWmUserPosts(username) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://www.tikwm.com/"
  };
  const attempts = [
    { url: `https://www.tikwm.com/api/user/posts?unique_id=${encodeURIComponent(username)}&count=30`, method: "GET" },
    { url: `https://tikwm.com/api/user/posts?unique_id=${encodeURIComponent(username)}&count=30`, method: "GET" },
    {
      url: "https://www.tikwm.com/api/user/posts",
      method: "POST",
      extraHeaders: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ unique_id: username, count: "30" }).toString()
    }
  ];
  let lastErr = null;
  for (const att of attempts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const upstream = await fetch(att.url, {
        method: att.method,
        headers: { ...headers, ...(att.extraHeaders || {}) },
        body: att.body,
        signal: controller.signal
      });
      const json = await upstream.json().catch(() => null);
      clearTimeout(timer);
      if (!upstream.ok) {
        lastErr = new Error(`Metadata service returned HTTP ${upstream.status}`);
        continue;
      }
      if (json && json.code === 0 && Array.isArray(json?.data?.videos)) {
        return json.data.videos;
      }
      lastErr = new Error((json && json.msg) || "No public videos found.");
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr || new Error("Could not reach TikTok metadata service.");
}

function normalizeZernioBestTimeWindows(data) {
  const rawSlots = Array.isArray(data?.bestTimes) ? data.bestTimes
    : Array.isArray(data?.slots) ? data.slots
    : Array.isArray(data?.windows) ? data.windows
    : Array.isArray(data?.data) ? data.data
    : [];
  if (!rawSlots.length) return [];
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const formatDay = (raw) => {
    if (raw === undefined || raw === null || raw === "") return "";
    if (typeof raw === "number" && raw >= 0 && raw <= 6) return dayNames[raw];
    const str = String(raw).trim();
    if (/^[0-6]$/.test(str)) return dayNames[Number(str)];
    return str.slice(0, 3);
  };
  const hourLabel = (h) => { const hr = ((Number(h) % 24) + 24) % 24; return `${hr % 12 || 12}:00 ${hr >= 12 ? "PM" : "AM"}`; };
  const mapped = rawSlots.map((slot) => {
    const h = Number(slot.hour ?? slot.hour_utc ?? slot.startHour ?? slot.utcHour ?? NaN);
    const dayStr = formatDay(slot.day_of_week ?? slot.dayOfWeek ?? slot.day);
    const timePart = slot.windowLabel || slot.label || (Number.isFinite(h) ? `${hourLabel(h)} – ${hourLabel(h + 3)}` : null);
    if (!timePart) return null;
    const label = dayStr ? `${dayStr} · ${timePart}` : timePart;
    const avgViews = Math.round(Number(slot.avgViews ?? slot.avg_views ?? slot.views ?? slot.averageViews ?? slot.average_views ?? 0));
    const avgEngRaw = slot.avgEngagement ?? slot.avg_engagement ?? slot.engagementRate ?? slot.engagement_rate ?? slot.engagement ?? slot.score ?? 0;
    const avgEngagement = Number(Number(avgEngRaw || 0).toFixed(1));
    const posts = Math.max(1, Number(slot.posts ?? slot.postCount ?? slot.post_count ?? slot.count ?? slot.sampleSize ?? slot.sample_size ?? 1));
    const rawScore = Number(slot.scorePct ?? slot.score ?? avgViews ?? avgEngagement ?? posts ?? 0);
    return { windowLabel: label, avgViews, avgEngagement, posts, _rawScore: rawScore };
  }).filter(Boolean);

  // Deduplicate identical labels keeping the highest-scoring entry
  const dedup = new Map();
  for (const item of mapped) {
    const prev = dedup.get(item.windowLabel);
    if (!prev || item._rawScore > prev._rawScore) dedup.set(item.windowLabel, item);
  }
  const ranked = Array.from(dedup.values()).sort((a, b) => b._rawScore - a._rawScore).slice(0, 4);
  if (!ranked.length) return [];
  const maxScore = Math.max(...ranked.map((m) => m._rawScore), 1);
  return ranked.map(({ _rawScore, ...rest }) => ({
    ...rest,
    scorePct: Math.max(35, Math.min(100, Math.round((_rawScore / maxScore) * 100) || 60))
  }));
}

function normalizeZernioPostsForBestTimes(rawPosts) {
  if (!Array.isArray(rawPosts)) return [];
  return rawPosts.map((p) => {
    const rawTs = p.publishedAt || p.createdAt || p.create_time || p.timestamp || p.postedAt;
    let tsSec = 0;
    if (typeof rawTs === "number") tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
    else if (rawTs) {
      const parsed = Date.parse(String(rawTs));
      if (Number.isFinite(parsed)) tsSec = Math.floor(parsed / 1000);
    }
    const m = p.metrics || p.analytics || p.stats || {};
    return {
      create_time: tsSec,
      play_count: Number(m.views ?? m.playCount ?? p.views ?? p.play_count ?? 0),
      digg_count: Number(m.likes ?? m.likeCount ?? p.likes ?? p.digg_count ?? 0),
      comment_count: Number(m.comments ?? m.commentCount ?? p.comments ?? p.comment_count ?? 0),
      share_count: Number(m.shares ?? m.shareCount ?? p.shares ?? p.share_count ?? 0)
    };
  }).filter((v) => v.create_time > 0);
}

app.get("/api/tiktok/best-times", async (req, res) => {
  const username = String(req.query.username || "").trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9._]{2,32}$/.test(username)) {
    return res.status(400).json({ ok: false, error: "Enter a valid TikTok username." });
  }

  // 1) Primary: Zernio API (connected TikTok account — reliable, no 403)
  if (req.userId) {
    try {
      const record = await getZernioCredential(req.userId);
      if (record?.apiKeyCiphertext) {
        const apiKey = decryptSecret(record.apiKeyCiphertext);
        let accountId = String(record.accountId || "").trim();
        let matchedHandle = username;
        try {
          const accRes = await zernioRequest(apiKey, "/v1/accounts", { method: "GET" });
          const accList = Array.isArray(accRes) ? accRes : (accRes?.accounts || accRes?.data || []);
          const ttAccounts = accList.filter((a) => String(a.platform || a.provider || "").toLowerCase().includes("tiktok"));
          const exact = ttAccounts.find((a) => {
            const h = String(a.username || a.handle || a.displayName || "").replace(/^@/, "").toLowerCase();
            return h === username.toLowerCase();
          });
          if (exact) {
            accountId = String(exact.id || exact._id || exact.accountId || accountId);
            matchedHandle = String(exact.username || exact.handle || username).replace(/^@/, "");
          } else if (!accountId && ttAccounts.length) {
            accountId = String(ttAccounts[0].id || ttAccounts[0]._id || ttAccounts[0].accountId || "");
            matchedHandle = String(ttAccounts[0].username || ttAccounts[0].handle || username).replace(/^@/, "");
          }
        } catch (accErr) {
          console.warn("Zernio accounts lookup skipped:", accErr.message);
        }

        if (accountId) {
          // 1a) Try Zernio native best-time analytics endpoint
          try {
            const btData = await zernioRequest(
              apiKey,
              `/v1/analytics/best-time?platform=tiktok&accountId=${encodeURIComponent(accountId)}`,
              { method: "GET" }
            );
            const windows = normalizeZernioBestTimeWindows(btData);
            if (windows.length) {
              return res.json({
                ok: true,
                source: "zernio",
                handle: `@${matchedHandle}`,
                sampleSize: Number(btData?.sampleSize || btData?.totalPosts || windows.reduce((a, b) => a + b.posts, 0)),
                windows
              });
            }
          } catch (btErr) {
            console.warn("Zernio best-time endpoint unavailable, trying account posts:", btErr.message);
          }

          // 1b) Try Zernio account posts list
          try {
            const pData = await zernioRequest(
              apiKey,
              `/v1/accounts/${encodeURIComponent(accountId)}/posts`,
              { method: "GET" }
            );
            const rawPosts = Array.isArray(pData) ? pData : (pData?.posts || pData?.data || []);
            const normalized = normalizeZernioPostsForBestTimes(rawPosts);
            if (normalized.length) {
              return res.json({
                ok: true,
                source: "zernio",
                handle: `@${matchedHandle}`,
                sampleSize: normalized.length,
                windows: computeBestUploadWindows(normalized)
              });
            }
          } catch (pErr) {
            console.warn("Zernio account posts lookup skipped:", pErr.message);
          }
        }
      }
    } catch (zErr) {
      console.warn("Zernio best-times check skipped:", zErr.message);
    }
  }

  // 2) Silent fallback to public metadata feed (never expose internal vendor name)
  try {
    const videos = await fetchTikWmUserPosts(username);
    if (!videos.length) {
      return res.status(404).json({ ok: false, error: `No public videos found for @${username}.` });
    }
    return res.json({ ok: true, source: "public", handle: `@${username}`, sampleSize: videos.length, windows: computeBestUploadWindows(videos) });
  } catch (err) {
    console.error("TikTok creator lookup failed:", err.message);
    return res.status(502).json({
      ok: false,
      error: "Could not load upload analytics right now. Connect your TikTok account in Zernio (TT Auto Post) or try again later."
    });
  }
});


app.get("/api/tiktok/trending-hashtags", async (_req, res) => {
  return res.json({
    ok: true,
    source: "default",
    hashtags: ["#fyp", "#burmese", "#creatorsearchinsights"]
  });
});

// ── Core Endpoints ──
app.get("/", (_req, res) => {
  res.send("YeYintZ Auth + VIP Bot Backend Running.");
});

app.get("/api/telegram-config", (_req, res) => {
  res.json({
    configured: Boolean(BOT_TOKEN && (BOT_USERNAME || CLIENT_ID)),
    botUsername: BOT_USERNAME,
    clientId: CLIENT_ID || (BOT_TOKEN ? BOT_TOKEN.split(":")[0] : "")
  });
});

app.get("/api/avatar/:uid", async (req, res) => {
  try {
    const id = resolveCanonicalUserId(req.params.uid) || String(req.params.uid || "");
    const rec = usersDb[id];
    if (!rec) return res.status(404).json({ ok: false });

    let fileUrl = null;
    if (bot && rec.tg_photo_file_id) {
      fileUrl = await bot.getFileLink(rec.tg_photo_file_id).catch(() => null);
    }
    if (!fileUrl && rec.photo_url) {
      fileUrl = rec.photo_url;
    }
    if (!fileUrl) {
      return res.status(404).json({ ok: false });
    }

    const imgRes = await fetch(fileUrl);
    if (!imgRes.ok) {
      return res.status(404).json({ ok: false });
    }

    const contentType = imgRes.headers.get("content-type") || "image/jpeg";
    const buf = Buffer.from(await imgRes.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(buf);
  } catch {
    return res.status(404).json({ ok: false });
  }
});

app.get("/api/me", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const stats = getGlobalStats();
  if (!req.userId) {
    return res.json({
      user: null,
      logged_in: false,
      botUsername: BOT_USERNAME,
      uiThemeVersion: uiThemeDb.version || 1,
      usage: { used: 0, limit: TIER_CONFIG.free.dailyLimit, remaining: TIER_CONFIG.free.dailyLimit },
      ...stats
    });
  }

  const rec = await syncTelegramProfilePhoto(req.userId);
  const cfg = TIER_CONFIG[rec.tier] || TIER_CONFIG.free;
  const usage = getUserUsage(req.userId);
  const avatarUrl = buildAvatarUrl(req, rec) || rec.photo_url || null;

  res.json({
    logged_in: true,
    botUsername: BOT_USERNAME,
    uiThemeVersion: uiThemeDb.version || 1,
    user: {
      id: rec.id,
      is_owner: String(rec.id) === OWNER_ID,
      username: rec.username,
      display_name: rec.display_name,
      photo_url: avatarUrl,
      avatar_url: avatarUrl,
      tier: cfg,
      expire: rec.expire
    },
    usage,
    ...stats
  });
});

app.post("/api/auth/telegram", async (req, res) => {
  try {
    const body = req.body || {};
    let tgUser = null;

    if (body.id_token) {
      const claims = await verifyTelegramIdToken(body.id_token);
      if (!claims) {
        return res.status(401).json({ ok: false, error: "Invalid Telegram ID token." });
      }
      tgUser = extractTgUserFromClaims(claims);
    } else if (body.code) {
      const cid = CLIENT_ID || (BOT_TOKEN ? BOT_TOKEN.split(":")[0] : "");
      const basicAuth = Buffer.from(`${cid}:${BOT_TOKEN}`).toString("base64");
      const tokenRes = await fetch("https://oauth.telegram.org/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basicAuth}`
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: String(body.code),
          redirect_uri: String(body.redirect_uri || `${PRIMARY_ORIGIN}/engine/`)
        })
      });
      const tokenJson = await tokenRes.json();
      const claims = (await verifyTelegramIdToken(tokenJson.id_token)) || (tokenRes.ok ? decodeJwtPayload(tokenJson.id_token) : null);
      tgUser = extractTgUserFromClaims(claims);
      if (!tgUser) {
        return res.status(401).json({ ok: false, error: "Telegram OIDC token exchange failed." });
      }
    } else if (body.id && body.hash) {
      if (!verifyLegacyTelegramHash(body)) {
        return res.status(401).json({ ok: false, error: "Invalid Telegram signature." });
      }
      const username = body.username || "";
      tgUser = {
        id: resolveCanonicalUserId(String(body.id), username),
        oidc_sub: null,
        username,
        display_name: [body.first_name, body.last_name].filter(Boolean).join(" ").trim() || "Telegram User",
        photo_url: body.photo_url || null
      };
    }

    if (!tgUser || !tgUser.id) {
      return res.status(400).json({ ok: false, error: "Unsupported Telegram auth payload." });
    }

    const membership = await checkTelegramChannelMember(tgUser.id);
    if (!membership.joined) {
      return res.status(403).json({
        ok: false,
        code: "CHANNEL_JOIN_REQUIRED",
        channel: REQUIRED_TG_CHANNEL,
        channelUrl: REQUIRED_TG_CHANNEL_URL,
        error: `Please join ${REQUIRED_TG_CHANNEL} on Telegram before creating or opening your account.`
      });
    }

    const existing = resolveUserRecord(tgUser.id);
    const updated = {
      ...existing,
      id: tgUser.id,
      oidc_sub: tgUser.oidc_sub || existing.oidc_sub || null,
      username: tgUser.username || existing.username || "",
      display_name: tgUser.display_name || existing.display_name || "User",
      photo_url: tgUser.photo_url || existing.photo_url || null
    };
    usersDb[tgUser.id] = updated;
    scheduleSaveUsers();

    const synced = await syncTelegramProfilePhoto(tgUser.id, tgUser.photo_url, true);
    const sessionToken = signSession({ id: synced.id, ts: Date.now() });

    res.setHeader(
      "Set-Cookie",
      `y2z_session=${sessionToken}; Path=/; Max-Age=${30 * 24 * 60 * 60}; HttpOnly; Secure; SameSite=None`
    );

    const cfg = TIER_CONFIG[synced.tier] || TIER_CONFIG.free;
    const usage = getUserUsage(synced.id);
    const stats = getGlobalStats();
    const avatarUrl = buildAvatarUrl(req, synced);

    res.json({
      ok: true,
      token: sessionToken,
      botUsername: BOT_USERNAME,
      uiThemeVersion: uiThemeDb.version || 1,
      user: {
        id: synced.id,
        is_owner: String(synced.id) === OWNER_ID,
        username: synced.username,
        display_name: synced.display_name,
        photo_url: avatarUrl,
        avatar_url: avatarUrl,
        tier: cfg,
        expire: synced.expire
      },
      usage,
      ...stats
    });
  } catch (err) {
    console.error("Auth error:", err);
    res.status(500).json({ ok: false, error: err.message || "Authentication failed." });
  }
});

app.post("/api/record-usage", (req, res) => {
  if (!req.userId) return res.status(401).json({ ok: false, error: "Not logged in" });
  const id = req.userId;
  const date = todayUTC();
  const prev = usageDb[id] || { date, count: 0, total: 0 };
  const todayCount = prev.date === date ? Number(prev.count || 0) + 1 : 1;
  const totalCount = Number(prev.total || 0) + 1;

  usageDb[id] = { date, count: todayCount, total: totalCount };
  scheduleSaveUsage();

  res.json({ ok: true, usage: getUserUsage(id), ...getGlobalStats() });
});

app.post("/api/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "y2z_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None");
  res.json({ ok: true });
});

// ── Telegram VIP Payment & Admin Bot ──
if (bot) {
  const pendingPlan = {};
  const chatHistory = new Map();
  const chatQueues = new Map();

  function enqueueChatTask(chatId, taskFn) {
    const key = String(chatId);
    const prev = chatQueues.get(key) || Promise.resolve();
    const next = prev.then(taskFn).catch((err) => {
      console.error("Bot chat task error:", err.message);
    });
    chatQueues.set(key, next);
    return next;
  }

  async function purgeChatHistory(chatId) {
    const key = String(chatId);
    const ids = chatHistory.get(key) || [];
    if (!ids.length) return;
    chatHistory.set(key, []);
    await Promise.allSettled(ids.map((msgId) => bot.deleteMessage(chatId, msgId)));
  }

  function trackMessageId(chatId, msgId) {
    if (!msgId) return;
    const key = String(chatId);
    const list = chatHistory.get(key) || [];
    list.push(msgId);
    chatHistory.set(key, list);
  }

  async function sendCleanMessage(chatId, text, options = {}) {
    const sent = await bot.sendMessage(chatId, text, options);
    trackMessageId(chatId, sent.message_id);
    return sent;
  }

  function setUserTier(uid, tierKey, days) {
    const id = resolveCanonicalUserId(uid) || String(uid);
    const rec = resolveUserRecord(id);
    rec.tier = tierKey;
    rec.expire = days ? new Date(Date.now() + days * 86400000).toISOString() : null;
    usersDb[id] = rec;
    scheduleSaveUsers();
    return rec;
  }

  async function sendAdminPanel(chatId) {
    migrateDuplicateAccounts();
    const allIds = Array.from(new Set([...Object.keys(usersDb), ...PRO_USER_IDS, ...PLUS_USER_IDS]));
    if (!allIds.length) {
      return sendCleanMessage(chatId, "📭 No registered users in database yet.");
    }

    const lines = ["👑 <b>YeYintZ Admin Panel</b>\n"];
    const keyboard = [];

    for (const id of allIds.slice(-15)) {
      const u = resolveUserRecord(id);
      const uname = u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.display_name || "User");
      const tierBadge = u.tier === "pro" ? "💎 PRO" : u.tier === "plus" ? "⭐ PLUS" : "🆓 FREE";
      const usageInfo = getUserUsage(id);
      lines.push(`• <code>${id}</code> · ${uname} · <b>${tierBadge}</b> (${usageInfo.used} used)`);

      keyboard.push([
        { text: `💎 Pro (${id})`, callback_data: `adm_pro_${id}` },
        { text: `⭐ Plus (${id})`, callback_data: `adm_plus_${id}` },
        { text: `🆓 Free`, callback_data: `adm_free_${id}` }
      ]);
      keyboard.push([
        { text: `🔄 Reset Usage (${id})`, callback_data: `adm_rst_${id}` },
        { text: `🗑 Delete Acc & Data`, callback_data: `adm_del_${id}` }
      ]);
    }

    lines.push("\n<i>Commands: /del &lt;id&gt; · /reset &lt;id&gt; · /panel</i>");

    return sendCleanMessage(chatId, lines.join("\n"), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: keyboard }
    });
  }

  bot.on("message", (msg) => {
    if (!msg || !msg.chat || !msg.from) return;
    const chatId = msg.chat.id;
    const uid = resolveCanonicalUserId(String(msg.from.id), msg.from.username || "");
    const text = String(msg.text || "").trim();

    enqueueChatTask(chatId, async () => {
      await purgeChatHistory(chatId);

      if (!msg.photo) {
        trackMessageId(chatId, msg.message_id);
      }

      const existing = resolveUserRecord(uid);
      usersDb[uid] = {
        ...existing,
        id: uid,
        username: msg.from.username || existing.username || "",
        display_name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ").trim() || "User"
      };
      scheduleSaveUsers();
      syncTelegramProfilePhoto(uid).catch(() => {});

      if (msg.photo && msg.photo.length > 0) {
        const plan = pendingPlan[uid] || "pro";
        const uname = msg.from.username ? `@${escapeHtml(msg.from.username)}` : escapeHtml(msg.from.first_name || "User");
        const photoId = msg.photo[msg.photo.length - 1].file_id;

        await sendCleanMessage(chatId, "✅ Screenshot လက်ခံရရှိပါပြီ။ Admin အတည်ပြုပေးသည်ကို ခဏစောင့်ပေးပါ။");

        await bot.sendPhoto(OWNER_ID, photoId, {
          caption:
            `💰 <b>New Payment Proof</b>\n` +
            `User: ${uname} (<code>${uid}</code>)\n` +
            `Requested Plan: <b>${escapeHtml(plan.toUpperCase())}</b>`,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Confirm Plus (1M)", callback_data: `adm_plus_${uid}` },
                { text: "💎 Confirm Pro (3M)", callback_data: `adm_pro_${uid}` }
              ],
              [{ text: "❌ Reject", callback_data: `adm_rej_${uid}` }]
            ]
          }
        });
        return;
      }

      const startMatch = text.match(/^\/start(?:\s+(.+))?$/i);
      if (startMatch) {
        const param = (startMatch[1] || "").trim();
        if (param === "buy_plus" || param === "buy_pro") {
          const plan = param === "buy_plus" ? "plus" : "pro";
          pendingPlan[uid] = plan;
          const priceText = plan === "plus" ? "Plus (1 Month) — 3,000 MMK" : "Pro (3 Months) — 5,000 MMK";
          await sendCleanMessage(
            chatId,
            `💳 <b>Upgrade to ${escapeHtml(priceText)}</b>\n\n` +
            `KPay Number: <code>${escapeHtml(KPAY_NUMBER)}</code>\n` +
            `Account Name: <b>${escapeHtml(KPAY_NAME)}</b>\n\n` +
            `ငွေလွှဲပြီးပါက <b>Screenshot</b> ကို ဒီ Chat ထဲသို့ ပို့ပေးပါ။ Admin စစ်ဆေးပြီး ချက်ချင်း Approve ပေးပါမည်။`,
            { parse_mode: "HTML" }
          );
          return;
        }

        const botMembership = await checkTelegramChannelMember(msg.from.id);
        if (!botMembership.joined) {
          await sendCleanMessage(
            chatId,
            `🔒 <b>Channel Join Required</b>\n\n` +
            `Y2Z Engine ကို အသုံးပြုရန် အရင်ဆုံး <b>${escapeHtml(REQUIRED_TG_CHANNEL)}</b> Channel ကို Join ပေးပါ။\n\n` +
            `Join ပြီးပါက <b>/start</b> ကို ပြန်နှိပ်ပြီး Website မှာ Login ဝင်နိုင်ပါပြီ။`,
            {
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [{ text: `📢 Join ${REQUIRED_TG_CHANNEL}`, url: REQUIRED_TG_CHANNEL_URL }],
                  [{ text: "✅ I Joined · Check Again", url: `https://t.me/${BOT_USERNAME}?start=check` }]
                ]
              }
            }
          );
          return;
        }

        const u = resolveUserRecord(uid);
        const safeName = escapeHtml(msg.from.first_name || "Creator");
        const safeTier = escapeHtml(u.tier.toUpperCase());
        await sendCleanMessage(
          chatId,
          `👋 Welcome <b>${safeName}</b>!\n\n` +
          `Your ID: <code>${uid}</code>\n` +
          `Current Plan: <b>${safeTier}</b>\n\n` +
          `• <b>Plus (1 Month)</b>: 3,000 MMK (250MB, 1440p, 10/day)\n` +
          `• <b>Pro (3 Months)</b>: 5,000 MMK (500MB, 4K, 120 FPS Pro, Unlimited + Software Access)\n\n` +
          `Plan ဝယ်ယူရန် Website မှ Buy ခလုတ်ကို နှိပ်ပါ သို့မဟုတ် ငွေလွှဲ Screenshot ပို့ပေးပါ။`,
          {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "⭐ Buy Plus (3,000 MMK)", callback_data: "select_plus" },
                  { text: "💎 Buy Pro (5,000 MMK)", callback_data: "select_pro" }
                ],
                [{ text: "🌐 Open TikTok Optimizer", url: `${PRIMARY_ORIGIN}/engine/` }]
              ]
            }
          }
        );
        return;
      }

      if (/^\/panel$/i.test(text) && uid === OWNER_ID) {
        await sendAdminPanel(chatId);
        return;
      }

      const delMatch = text.match(/^\/(?:del|delete)\s+(\d+)$/i);
      if (delMatch && uid === OWNER_ID) {
        const targetId = delMatch[1];
        const removed = deleteUserData(targetId);
        if (removed) {
          await sendCleanMessage(chatId, `🗑 User <code>${targetId}</code> ၏ Account နှင့် Data အားလုံးကို အပြီးတိုင် ဖျက်လိုက်ပါပြီ။`, { parse_mode: "HTML" });
        } else {
          await sendCleanMessage(chatId, `⚠️ User <code>${targetId}</code> ကို Database ထဲတွင် မတွေ့ပါ။`, { parse_mode: "HTML" });
        }
        return;
      }

      const resetMatch = text.match(/^\/reset\s+(\d+)$/i);
      if (resetMatch && uid === OWNER_ID) {
        const targetId = resetMatch[1];
        resetUserUsage(targetId);
        await sendCleanMessage(chatId, `🔄 User <code>${targetId}</code> ၏ Usage အကြိမ်ရေကို Reset လုပ်ပြီးပါပြီ။`, { parse_mode: "HTML" });
        return;
      }

      const u = resolveUserRecord(uid);
      await sendCleanMessage(
        chatId,
        `ℹ️ <b>Y2Z Engine Bot</b>\n\n` +
        `ID: <code>${uid}</code> · Plan: <b>${escapeHtml(u.tier.toUpperCase())}</b>\n` +
        `• /start — Plan များကြည့်ရန်နှင့် Upgrade လုပ်ရန်` +
        (uid === OWNER_ID ? `\n• /panel — Admin Panel ဖွင့်ရန်` : ""),
        { parse_mode: "HTML" }
      );
    });
  });

  bot.on("callback_query", (query) => {
    const data = query.data || "";
    const fromId = resolveCanonicalUserId(String(query.from.id), query.from.username || "");
    const chatId = query.message.chat.id;

    enqueueChatTask(chatId, async () => {
      if (data === "select_plus" || data === "select_pro") {
        await purgeChatHistory(chatId);
        const plan = data === "select_plus" ? "plus" : "pro";
        pendingPlan[fromId] = plan;
        const priceText = plan === "plus" ? "Plus (1 Month) — 3,000 MMK" : "Pro (3 Months) — 5,000 MMK";
        await bot.answerCallbackQuery(query.id);
        await sendCleanMessage(
          chatId,
          `💳 <b>Upgrade to ${escapeHtml(priceText)}</b>\n\n` +
          `KPay Number: <code>${escapeHtml(KPAY_NUMBER)}</code>\n` +
          `Account Name: <b>${escapeHtml(KPAY_NAME)}</b>\n\n` +
          `ငွေလွှဲ Screenshot ကို ဒီ Chat ထဲ ပို့ပေးပါ။`,
          { parse_mode: "HTML" }
        );
        return;
      }

      if (fromId !== OWNER_ID) {
        await bot.answerCallbackQuery(query.id, { text: "Admin only.", show_alert: true });
        return;
      }

      if (data.startsWith("adm_plus_")) {
        const targetId = data.replace("adm_plus_", "");
        setUserTier(targetId, "plus", 30);
        await bot.answerCallbackQuery(query.id, { text: "Plus Activated!" });
        await sendCleanMessage(chatId, `✅ User <code>${targetId}</code> upgraded to <b>PLUS (30 Days)</b>.`, { parse_mode: "HTML" });
        await sendCleanMessage(targetId, "🎉 သင်၏ <b>Plus (1 Month)</b> Plan ကို Admin မှ အတည်ပြုပေးလိုက်ပါပြီ! Website ကို Refresh လုပ်ပြီး အသုံးပြုနိုင်ပါပြီ။", { parse_mode: "HTML" }).catch(() => {});
      } else if (data.startsWith("adm_pro_")) {
        const targetId = data.replace("adm_pro_", "");
        setUserTier(targetId, "pro", 90);
        await bot.answerCallbackQuery(query.id, { text: "Pro Activated!" });
        await sendCleanMessage(chatId, `💎 User <code>${targetId}</code> upgraded to <b>PRO (90 Days)</b>.`, { parse_mode: "HTML" });
        await sendCleanMessage(targetId, "🎉 သင်၏ <b>Pro (3 Months)</b> Plan ကို Admin မှ အတည်ပြုပေးလိုက်ပါပြီ! 120 FPS Pro နှင့် Unlimited Upload ကို ချက်ချင်း သုံးနိုင်ပါပြီ။", { parse_mode: "HTML" }).catch(() => {});
      } else if (data.startsWith("adm_free_")) {
        const targetId = data.replace("adm_free_", "");
        setUserTier(targetId, "free", null);
        await bot.answerCallbackQuery(query.id, { text: "Set to Free." });
        await sendCleanMessage(chatId, `🆓 User <code>${targetId}</code> set to <b>FREE</b>.`, { parse_mode: "HTML" });
      } else if (data.startsWith("adm_rst_")) {
        const targetId = data.replace("adm_rst_", "");
        resetUserUsage(targetId);
        await bot.answerCallbackQuery(query.id, { text: "Usage Reset!" });
        await sendCleanMessage(chatId, `🔄 User <code>${targetId}</code> usage counter reset to 0.`, { parse_mode: "HTML" });
      } else if (data.startsWith("adm_del_")) {
        const targetId = data.replace("adm_del_", "");
        deleteUserData(targetId);
        await bot.answerCallbackQuery(query.id, { text: "User & Data Deleted!", show_alert: true });
        await sendCleanMessage(chatId, `🗑 User <code>${targetId}</code> ၏ Account နှင့် Data အားလုံးကို ဖျက်လိုက်ပါပြီ။`, { parse_mode: "HTML" });
      } else if (data.startsWith("adm_rej_")) {
        const targetId = data.replace("adm_rej_", "");
        await bot.answerCallbackQuery(query.id, { text: "Rejected." });
        await sendCleanMessage(chatId, `❌ Rejected payment for <code>${targetId}</code>.`, { parse_mode: "HTML" });
        await sendCleanMessage(targetId, "❌ သင်ပို့ထားသော ငွေလွှဲ Screenshot ကို အတည်မပြုနိုင်ပါ။ ကျေးဇူးပြု၍ Admin ထံ ဆက်သွယ်ပေးပါ။").catch(() => {});
      }
    });
  });
}

const { registerShopRoutes } = require("./shop-routes");
registerShopRoutes(app, { getMongoDatabase, OWNER_ID, resolveUserRecord });

async function startServer() {
  try {
    await initMongoPersistence();
    app.listen(PORT, () => {
      console.log(`Y2Z Engine v2.1 backend running on port ${PORT} with MongoDB persistence`);
    });
  } catch (error) {
    console.error("Backend startup failed: MongoDB connection or initialization failed.", error.message);
    try { if (bot) await bot.stopPolling(); } catch {}
    process.exitCode = 1;
  }
}

void startServer();
