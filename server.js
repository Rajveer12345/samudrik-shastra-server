const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3001;
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const ADMIN_PASS = process.env.ADMIN_PASSWORD || "admin123";
const DB = { readings: [] }; // in-memory cache for this session only

// ── PERSISTENT DATABASE (MySQL, provisioned by GoDaddy Node.js Hosting) ──
let mysql;
try { mysql = require("mysql2/promise"); } catch(e) { console.error("mysql2 not installed — persistent storage disabled:", e.message); }

let dbPool = null;
if (mysql && process.env.DB_HOST) {
  dbPool = mysql.createPool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0
  });
}

async function initDB() {
  if (!dbPool) { console.log("No database configured — running without persistent customer history"); return; }
  try {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS readings (
        id VARCHAR(64) PRIMARY KEY,
        email VARCHAR(255),
        name VARCHAR(255),
        dob VARCHAR(20),
        gender VARCHAR(20),
        concerns TEXT,
        reading_json LONGTEXT,
        palm_image_base64 LONGTEXT,
        created_at DATETIME
      )
    `);
    await dbPool.query(`CREATE INDEX idx_readings_email ON readings (email(191))`).catch(()=>{}); // ignore if already exists
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS consultation_notes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255),
        note TEXT,
        created_at DATETIME
      )
    `);
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS consult_requests (
        payment_id VARCHAR(64) PRIMARY KEY,
        order_id VARCHAR(64),
        email VARCHAR(255),
        name VARCHAR(255),
        question TEXT,
        reading_context TEXT,
        amount INT,
        status VARCHAR(32),
        created_at DATETIME
      )
    `);
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS reading_payments (
        payment_id VARCHAR(64) PRIMARY KEY,
        email VARCHAR(255),
        created_at DATETIME
      )
    `);
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS review_code_uses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        created_at DATETIME
      )
    `);
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS past_feedback (
        record_id VARCHAR(64) PRIMARY KEY,
        email VARCHAR(255),
        answers VARCHAR(16),
        total INT,
        yes_count INT,
        partly_count INT,
        no_count INT,
        approx TINYINT,
        created_at DATETIME,
        updated_at DATETIME
      )
    `);
    console.log("Database ready — persistent customer history enabled");
  } catch(e) {
    console.error("Database init failed — persistent storage disabled:", e.message);
    dbPool = null;
  }
}

// Shown to customers whenever the reading engine fails for ANY reason
// (quota, billing, network, malformed response, etc). Never reveals
// which service is used internally — just a calm, generic message.
const GENERIC_ERROR = "We're experiencing a technical issue right now and couldn't complete your reading. Your payment is safe — please try again in a little while, or contact jyotish@bhagyakar.com and we'll sort it out for you.";

// ── RAZORPAY ─────────────────────────────────────────────
const RZP_KEY_ID     = process.env.RAZORPAY_KEY_ID     || "";
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || "";
const READING_PRICE  = 99900; // ₹999 in paise — Classical, full price
const PROGRESS_READING_PRICE = 69900; // ₹699 in paise — Classical, returning customer
const READING_PRICE_HASTA = 119900; // ₹1199 in paise — Ancient Texts, full price
const PROGRESS_READING_PRICE_HASTA = 89900; // ₹899 in paise — Ancient Texts, returning customer
const READING_PRICE_BOTH = 149900; // ₹1499 in paise — Compare Both, full price
const PROGRESS_READING_PRICE_BOTH = 119900; // ₹1199 in paise — Compare Both, returning customer
const CONSULT_PRICE = 49900; // ₹499 in paise — personal consultation session (only for customers who already have a reading)
const CONSULT_LABEL = "BhagyaKar Personal Consultation";
const CURRENCY       = "INR";

function razorpayRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const auth = Buffer.from(RZP_KEY_ID + ":" + RZP_KEY_SECRET).toString("base64");
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: "api.razorpay.com",
      path: "/v1" + path,
      method: method,
      headers: {
        "Authorization": "Basic " + auth,
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {})
      }
    }, res => {
      const parts = [];
      res.on("data", d => parts.push(d));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(parts).toString())); }
        catch(e) { reject(e); }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createRazorpayOrder(amount, productLabel, extraNotes) {
  return razorpayRequest("POST", "/orders", {
    amount: amount || READING_PRICE,
    currency: CURRENCY,
    receipt: "bhagyakar_" + Date.now(),
    notes: Object.assign({ product: productLabel || "BhagyaKar Palm Reading" }, extraNotes || {})
  });
}

async function verifyRazorpayPayment(orderId, paymentId, signature) {
  const crypto = require("crypto");
  const expected = crypto
    .createHmac("sha256", RZP_KEY_SECRET)
    .update(orderId + "|" + paymentId)
    .digest("hex");
  return expected === signature;
}

// ── READING PAYMENT CHECK ────────────────────────────────
// A reading is only produced for a payment that Razorpay confirms is real, completed, for the same
// reading type that was requested, and not already used for another reading.
const READING_PRICES_BY_ENGINE = {
  classical: [READING_PRICE, PROGRESS_READING_PRICE],
  hasta:     [READING_PRICE_HASTA, PROGRESS_READING_PRICE_HASTA],
  both:      [READING_PRICE_BOTH, PROGRESS_READING_PRICE_BOTH]
};
function normaliseEngine(e) { return (e === "hasta" || e === "both") ? e : "classical"; }

async function checkReadingPayment(paymentId, requestedEngine) {
  if (typeof paymentId !== "string" || !/^pay_[A-Za-z0-9]+$/.test(paymentId)) {
    return { ok:false, status:402, error:"Payment required" };
  }
  const notConfirmed = "We could not confirm your payment for this reading. If money was deducted, please contact jyotish@bhagyakar.com with your payment ID: " + paymentId;
  let pay, order;
  try {
    pay = await razorpayRequest("GET", "/payments/" + paymentId);
    if (pay && pay.order_id) order = await razorpayRequest("GET", "/orders/" + encodeURIComponent(pay.order_id));
  } catch(e) {
    console.error("Reading payment lookup failed:", e.message);
    return { ok:false, status:503, verifyFailed:true, error:"We could not confirm your payment just now. Your payment is safe. Please try again in a few minutes, or contact jyotish@bhagyakar.com with your payment ID: " + paymentId };
  }
  if (!pay || pay.error || !pay.order_id || pay.currency !== CURRENCY || !["captured","authorized"].includes(pay.status)) {
    console.error("Reading payment not usable:", JSON.stringify({ id:paymentId, status:pay&&pay.status, error:pay&&pay.error&&pay.error.description }));
    return { ok:false, status:402, error:notConfirmed };
  }
  if (!order || order.error || order.id !== pay.order_id || order.amount !== pay.amount) {
    console.error("Reading payment order mismatch:", paymentId);
    return { ok:false, status:402, error:notConfirmed };
  }
  const notes = (order.notes && !Array.isArray(order.notes)) ? order.notes : {};
  const want = normaliseEngine(requestedEngine);
  if (notes.engine === "consult") { // a consultation payment can never buy a reading
    console.error("Consultation payment presented for a reading:", paymentId);
    return { ok:false, status:402, error:notConfirmed };
  }
  if (notes.engine && notes.engine !== want) {
    console.error("Payment was for a different reading type:", paymentId, notes.engine, "vs", want);
    return { ok:false, status:402, error:notConfirmed };
  }
  if (!READING_PRICES_BY_ENGINE[want].includes(order.amount)) {
    console.error("Payment amount does not match the reading requested:", paymentId, order.amount, want);
    return { ok:false, status:402, error:notConfirmed };
  }
  return { ok:true };
}

const usedReadingPayments = new Set(); // only used if there is no database
async function claimReadingPayment(paymentId, email) {
  if (dbPool) {
    try {
      await dbPool.query("INSERT INTO reading_payments (payment_id, email, created_at) VALUES (?,?,?)", [paymentId, email ? String(email).slice(0,255) : null, new Date()]);
      return "ok";
    } catch(e) {
      if (e && e.code === "ER_DUP_ENTRY") return "used";
      console.error("Could not record reading payment:", e.message);
      return "error";
    }
  }
  if (usedReadingPayments.has(paymentId)) return "used";
  usedReadingPayments.add(paymentId);
  return "ok";
}
async function releaseReadingPayment(paymentId) {
  if (dbPool) {
    try { await dbPool.query("DELETE FROM reading_payments WHERE payment_id=?", [paymentId]); }
    catch(e) { console.error("Could not release reading payment:", e.message); }
  } else {
    usedReadingPayments.delete(paymentId);
  }
}

// Returns true / false, or null if it could not be checked (no database, or a database error)
async function customerHasReading(email) {
  if (!dbPool || !email) return null;
  try {
    const [rows] = await dbPool.query("SELECT id FROM readings WHERE email=? LIMIT 1", [String(email).trim()]);
    return rows.length > 0;
  } catch(e) {
    console.error("Reading lookup failed:", e.message);
    return null;
  }
}

function escHtml(v) {
  return String(v == null ? "" : v).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

// ── ALLOWED ORIGINS ──────────────────────────────────────
const ALLOWED_ORIGINS = [
  "https://bhagyakar.com",
  "https://www.bhagyakar.com",
  // Temporary — remove once Render is fully retired:
  "https://samudrik-shastra-server.onrender.com"
];

function cors(res, req) {
  const origin = req && req.headers && req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else if (!origin) {
    // Direct server-to-server or same-origin — allow
    res.setHeader("Access-Control-Allow-Origin", "https://bhagyakar.com");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Vary", "Origin");
}

// ── RATE LIMITER ──────────────────────────────────────────
// Max 3 readings per IP per 24 hours (prevents bot abuse)
const rateLimitMap = new Map(); // ip -> { count, resetAt }
const RATE_LIMIT = 3;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true; // allowed
  }
  if (entry.count >= RATE_LIMIT) return false; // blocked
  entry.count++;
  return true; // allowed
}

// Clean up old entries every hour to prevent memory leak
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap.entries()) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, 60 * 60 * 1000);

// ── EMAIL (Zoho ZeptoMail) ────────────────────────────────
const ADMIN_EMAIL = "jyotish@bhagyakar.com";

async function sendEmail(to, subject, htmlBody) {
  // ── ZOHO ZEPTOMAIL ──
  // Set these two env vars once your ZeptoMail account is ready:
  //   ZEPTOMAIL_TOKEN — the "Send Mail Token" from your ZeptoMail Mail Agent
  //   ZEPTOMAIL_HOST  — "api.zeptomail.in" (India account) or "api.zeptomail.com" (global account)
  const ZEPTO_TOKEN = String(process.env.ZEPTOMAIL_TOKEN || "").trim().replace(/^["']|["']$/g,"").replace(/^Zoho-enczapikey\s+/i,"").trim();
  // Try the configured host first, then the standard India API host (a dashboard address such as cpaas.zoho.in is not a sending address)
  const ZEPTO_HOSTS = [String(process.env.ZEPTOMAIL_HOST || "").trim().replace(/^https?:\/\//,"").replace(/\/.*$/,""), "api.zeptomail.in"].filter((h,i,arr)=>h && arr.indexOf(h)===i);
  if (!ZEPTO_TOKEN) { console.log("ZeptoMail token not configured — skipping email"); return; }
  console.log("Sending email via ZeptoMail to:", to);
  // Remove broken characters (e.g. half an emoji) that can make the mail API refuse the message
  const clean = t => String(t||"").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/\u0000/g, "");
  const payload = JSON.stringify({
    from: { address: "jyotish@bhagyakar.com", name: "BhagyaKar" },
    to: [ { email_address: { address: to, name: "" } } ],
    subject: clean(subject),
    htmlbody: clean(htmlBody)
  });
  const sendOnce = (ZEPTO_HOST) => new Promise((resolve, reject) => {
    const req = https.request({
      hostname: ZEPTO_HOST,
      path: "/v1.1/email",
      method: "POST",
      headers: {
        "Authorization": "Zoho-enczapikey " + ZEPTO_TOKEN,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      }
    }, res => {
      let data = "";
      res.on("data", d => data += d);
      res.on("end", () => {
        console.log("ZeptoMail response:", res.statusCode, "host:", ZEPTO_HOST, "payload bytes:", Buffer.byteLength(payload), data.slice(0,300));
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(data)); } catch(_) { resolve({}); } }
        else { const err = new Error("ZeptoMail API error " + res.statusCode + ": " + data.slice(0,300)); err.status = res.statusCode; reject(err); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error("ZeptoMail request timed out")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
  // Try up to 3 times for temporary problems (server errors, network)
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const result = await sendOnce(ZEPTO_HOSTS[(attempt - 1) % ZEPTO_HOSTS.length]);
      console.log("Email sent successfully via ZeptoMail (attempt " + attempt + ")");
      return result;
    } catch(e) {
      lastErr = e;
      console.error("sendEmail attempt " + attempt + " failed:", e.message);
      if (e.status && e.status < 500 && e.status !== 404 && ZEPTO_HOSTS.length === 1) break; // a 4xx will not fix itself
      if (attempt < 4) await new Promise(r => setTimeout(r, attempt * 6000));
    }
  }
  // Self-check: if the full email failed, see whether a tiny one works, so the log shows where the problem is
  try {
    const tiny = JSON.stringify({ from:{address:"jyotish@bhagyakar.com",name:"BhagyaKar"}, to:[{email_address:{address:ADMIN_EMAIL,name:""}}], subject:"BhagyaKar email self-check", htmlbody:"<p>This is a short test sent automatically because a full email failed.</p>" });
    const st = await new Promise(resolve => {
      const rq = https.request({ hostname: ZEPTO_HOSTS[ZEPTO_HOSTS.length-1], path:"/v1.1/email", method:"POST",
        headers:{ "Authorization":"Zoho-enczapikey "+ZEPTO_TOKEN, "Content-Type":"application/json", "Content-Length":Buffer.byteLength(tiny) } },
        r => { let d=""; r.on("data",x=>d+=x); r.on("end",()=>resolve(r.statusCode+" "+d.slice(0,200))); });
      rq.on("error", e => resolve("error "+e.message)); rq.setTimeout(20000,()=>rq.destroy()); rq.write(tiny); rq.end();
    });
    console.log("[email-diagnostic] tiny test email result: " + st + " | token length: " + ZEPTO_TOKEN.length + " | token starts: " + ZEPTO_TOKEN.slice(0,4));
  } catch(_) {}
  throw lastErr;
}

function buildReadingEmail(name, age, stage, concerns, dasha, R) {
  const date = new Date().toLocaleDateString("en-IN", {day:"numeric",month:"long",year:"numeric"});
  const lq = R.line_quality || {};
  const lineBar = (score) => {
    const col = score>=7?"#2ECC71":score>=5?"#E67E22":"#E82929";
    return `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
      <div style="flex:1;background:#eee;border-radius:3px;height:6px">
        <div style="width:${score*10}%;background:${col};height:6px;border-radius:3px"></div>
      </div>
      <span style="font-size:11px;color:${col};font-weight:700;width:30px">${score}/10</span>
    </div>`;
  };

  const problems = (R.problems||[]).map(p => `
    <div style="border-left:3px solid ${p.severity==="significant"?"#E82929":p.severity==="moderate"?"#E67E22":"#F4D03F"};padding:10px 14px;margin-bottom:10px;background:#fafafa;border-radius:0 8px 8px 0">
      <div style="font-weight:700;color:#1a1a1a;margin-bottom:4px">${p.title||p.area||""} <span style="font-size:10px;font-weight:400;color:#888;text-transform:uppercase">${p.severity}</span></div>
      <div style="font-size:13px;color:#444;line-height:1.7">${p.issue||""}</div>
      ${p.resolution?`<div style="font-size:12px;color:#666;margin-top:6px"><b style="color:#C9C2D6">Resolution:</b> ${p.resolution}</div>`:""}
    </div>`).join("");

  const predictions = (R.predictions||[]).map(p => `
    <div style="border:1px solid #e8e8e8;border-radius:8px;padding:12px;margin-bottom:10px">
      <div style="font-weight:700;color:#1a1a1a;margin-bottom:4px">🔮 ${p.category||""}</div>
      <div style="font-size:13px;color:#444;line-height:1.7;margin-bottom:6px">${p.current_situation||""}</div>
      <div style="background:#f0faf5;border-radius:6px;padding:6px 10px;font-size:12px"><b style="color:#16A085">Window:</b> ${p.primary_window||""}</div>
    </div>`).join("");

  const escH = t => String(t == null ? "" : t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const pastEvents = (R.past_events||[]).map(e => `
    <div style="border-left:3px solid #A78BFA;padding:9px 12px;margin-bottom:8px;background:#faf7ff;border-radius:0 8px 8px 0">
      <div style="font-size:12px;color:#6B21A8;font-weight:700">Ages ${escH(e.age_from)} to ${escH(e.age_to)} (${escH(e.years)}) &middot; ${escH(e.area)}</div>
      <div style="font-size:13px;color:#333;line-height:1.6;margin-top:3px">${escH(e.event)}</div>
    </div>`).join("");

  const lagnas = (R.shubh_lagnas||[]).map((l,i) => `
    <div style="border-left:3px solid ${i===0?"#16A085":i===1?"#E67E22":"#2471A3"};padding:10px 14px;margin-bottom:10px;background:#fafafa;border-radius:0 8px 8px 0">
      <div style="font-weight:700;color:#1a1a1a">Shubh Lagna ${l.number} — ${l.probability||""} &nbsp;<span style="font-weight:400;font-size:12px;color:#666">📅 ${l.window||""}</span></div>
      <div style="font-size:13px;color:#444;line-height:1.7;margin:6px 0">${l.what_will_happen||""}</div>
      <div style="font-size:12px;color:#C9C2D6"><b>Remedy:</b> ${l.remedy_before||""}</div>
    </div>`).join("");

  const remedies = (R.remedies||[]).map(r => `
    <div style="border:1px solid #e8e8e8;border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;margin-bottom:4px">
        <b style="color:#5C3D73;font-size:12px">${r.type||""}</b>
        <span style="font-size:11px;color:#888">${r.timing||""}</span>
      </div>
      <div style="font-size:13px;color:#333;line-height:1.7">${r.remedy||""}</div>
    </div>`).join("");

  const strCol = { "Strong":"#2e8b57", "Moderate":"#E67E22", "Weak":"#C0392B", "Cannot judge":"#888" };
  const fingersHtml = (R.finger_analysis||[]).map(f => `
    <div style="border:1px solid #e8e8e8;border-radius:8px;padding:11px 12px;margin-bottom:8px">
      <div style="margin-bottom:3px"><b style="color:#5C3D73;font-size:12px">${escH(f.finger)}</b> <span style="font-size:11px;color:#888">${escH(f.planet)}</span> <span style="font-size:11px;font-weight:700;color:${strCol[f.strength]||"#888"}">${escH(f.strength)}</span>${f.change?` <span style="font-size:11px;color:#6B21A8">&middot; ${escH(f.change)}</span>`:""}</div>
      <div style="font-size:12px;color:#777;line-height:1.6">${escH(f.seen)}</div>
      <div style="font-size:13px;color:#333;line-height:1.6;margin-top:3px">${escH(f.meaning)}</div>
      ${f.fix?`<div style="font-size:12px;color:#2e8b57;line-height:1.6;margin-top:3px">Suggestion: ${escH(f.fix)}</div>`:""}
    </div>`).join("");
  const positives = (R.positive_signs||[]).map(x => `
    <div style="font-size:13px;color:#2d5a3a;line-height:1.7;margin-bottom:6px">&#9672; ${x.en||""}</div>`).join("");
  const vastuHtml = (R.vastu||[]).map(v => `
    <div style="border:1px solid #e8e8e8;border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="margin-bottom:4px"><b style="color:#5C3D73;font-size:12px">${v.direction||""}</b> <span style="font-size:11px;color:#2471A3;font-weight:700">${v.compass||""}</span></div>
      <div style="font-size:13px;color:#333;line-height:1.7">${v.en||""}</div>
    </div>`).join("");
  const lifestyleHtml = (R.lifestyle||[]).map(l => `
    <div style="border:1px solid #e8e8e8;border-left:3px solid #2e8b57;border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="font-size:12px;color:#2e8b57;font-weight:700;margin-bottom:4px">${l.title||""}</div>
      <div style="font-size:13px;color:#333;line-height:1.7">${l.en||""}</div>
      <div style="font-size:11px;color:#888;margin-top:4px">${l.frequency?"Frequency: "+l.frequency:""}${l.best_time?" &middot; Best time: "+l.best_time:""}</div>
    </div>`).join("");

  const gemstones = (R.gemstones||[]).map(g => `
    <div style="border:1px solid #e8e8e8;border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="font-weight:700;color:#1a1a1a;margin-bottom:4px">${g.title||g.stone||""} <span style="font-size:11px;color:#888">— ${g.planet||""}</span></div>
      <div style="font-size:13px;color:#444;line-height:1.7;margin-bottom:6px">${g.reason||""}</div>
      <div style="font-size:11px;color:#666">Weight: ${g.weight||""} &nbsp;·&nbsp; Metal: ${g.metal||""} &nbsp;·&nbsp; Wear: ${g.wear_on||""} &nbsp;·&nbsp; Day: ${g.day_to_wear||""}</div>
      ${g.mantra?`<div style="font-size:11px;color:#5C3D73;margin-top:4px">🕉 ${g.mantra}</div>`:""}
    </div>`).join("");

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Your BhagyaKar Reading</title></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Georgia,serif">
<div style="max-width:640px;margin:0 auto;background:#fff">

  <!-- HEADER -->
  <div style="background:linear-gradient(135deg,#1A0E1F,#1A0D2E);padding:32px 24px;text-align:center">
    <div style="font-size:36px;margin-bottom:8px">🔮</div>
    <div style="font-family:Georgia,serif;font-size:24px;color:#C9C2D6;letter-spacing:3px;margin-bottom:4px">✦ BhagyaKar ✦</div>
    <div style="font-size:11px;color:#D9D3E3;letter-spacing:4px">ANCIENT VEDIC PALM READING</div>
    <div style="font-size:12px;color:#9B90A8;margin-top:6px">${date}</div>
  </div>

  <!-- USER CARD -->
  <div style="background:#1A0D2E;padding:16px 24px;text-align:center;border-bottom:1px solid rgba(201,194,214,0.2)">
    <div style="font-size:16px;color:#C9C2D6;font-weight:700;margin-bottom:4px">${name}</div>
    <div style="font-size:12px;color:#D9D3E3">Age: ${age} years · ${stage}${concerns&&concerns.length?" · "+concerns.join(", "):""}</div>
  </div>

  <div style="padding:24px">

    <!-- OVERALL -->
    <div style="background:#f8f3fb;border:1px solid #d8c8e8;border-radius:10px;padding:18px;margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:10px;font-weight:700">✦ OVERALL READING ✦</div>
      <div style="font-size:14px;color:#1a1a1a;line-height:1.8;margin-bottom:12px">${R.overall_energy||""}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
        <div style="background:#fff;border:1px solid #eee;border-radius:8px;padding:10px">
          <div style="font-size:10px;color:#5C3D73;font-weight:700;margin-bottom:4px">HAND SHAPE</div>
          <div style="font-size:12px;color:#333;line-height:1.5">${R.hand_type||""}</div>
        </div>
        <div style="background:#fff;border:1px solid #eee;border-radius:8px;padding:10px">
          <div style="font-size:10px;color:#5C3D73;font-weight:700;margin-bottom:4px">DOMINANT MOUNT</div>
          <div style="font-size:12px;color:#333;line-height:1.5">${R.dominant_mount||""}</div>
        </div>
      </div>
      <div style="background:#fff;border:1px solid #eee;border-radius:8px;padding:12px;margin-bottom:10px">
        <div style="font-size:10px;color:#5C3D73;font-weight:700;margin-bottom:8px">LINE QUALITY</div>
        ${[["heartLine","Heart Line"],["headLine","Head Line"],["lifeLine","Life Line"],["fateLine","Fate Line"],["sunLine","Sun Line"]].map(([k,l])=>`
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:5px">
          <span style="font-size:11px;color:#666;width:65px">${l}</span>
          ${lineBar(lq[k]||0)}
        </div>`).join("")}
      </div>
      <div style="background:#f8f3fb;border:1px solid #d8c8e8;border-radius:8px;padding:10px;font-size:13px">
        🌟 <span style="color:#5C3D73">Most Favorable Period:</span> <b>${R.lucky_period||""}</b>
      </div>
    </div>

    <!-- DASHA -->
    <div style="background:#f8f4ff;border:1px solid #d4c5f0;border-radius:10px;padding:18px;margin-bottom:20px">
      <div style="font-size:11px;color:#6B21A8;letter-spacing:2px;margin-bottom:10px;font-weight:700">✦ YOUR VEDIC DASHA ✦</div>
      <div style="font-size:13px;color:#333;line-height:1.7;margin-bottom:12px">${R.dasha_summary||""}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        ${[["Mahadasha",(dasha&&dasha.maha?dasha.maha+" Dasha":"")],["Antardasha",(dasha&&dasha.antar?dasha.antar+" Antar":"")],["Afflicted Planet",R.afflicted_planet||""],["Dasha Ends",(dasha&&dasha.mahaEnds)||""]].map(([k,v])=>`
        <div style="background:#fff;border-radius:8px;padding:10px">
          <div style="font-size:9px;color:#888;margin-bottom:2px">${k}</div>
          <div style="font-size:13px;color:#6B21A8;font-weight:700">${v}</div>
        </div>`).join("")}
      </div>
    </div>

    ${positives ? `<div style="margin-bottom:20px;background:#f3faf5;border-radius:10px;padding:12px">
      <div style="font-size:11px;color:#2e8b57;letter-spacing:2px;margin-bottom:8px;font-weight:700">&#9672; POSITIVE SIGNS IN YOUR PALM</div>
      ${positives}
    </div>` : ""}

    ${fingersHtml ? `<div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:10px;font-weight:700">&#9995; YOUR FINGERS AND PLANETS</div>
      ${fingersHtml}
    </div>` : ""}

    ${pastEvents ? `<!-- PAST -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:6px;font-weight:700">&#10022; YOUR PAST, DOES IT MATCH? &#10022;</div>
      <div style="font-size:12px;color:#777;margin-bottom:10px">These are traditional interpretations of your palm and your Vedic timing. They are age windows, not exact dates.${R.timing && R.timing.approx ? " Add your time of birth next time for sharper dates." : ""}</div>
      ${pastEvents}
    </div>` : ""}

    <!-- SHUBH LAGNAS -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">✦ SHUBH LAGNA WINDOWS ✦</div>
      ${lagnas}
    </div>

    <!-- PREDICTIONS -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">🔮 PREDICTIONS</div>
      ${predictions}
    </div>

    <!-- PROBLEMS -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">⚡ PROBLEMS IDENTIFIED</div>
      ${problems}
    </div>

    <!-- REMEDIES -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">🔱 VEDIC REMEDIES</div>
      ${remedies}
    </div>

    <!-- GEMSTONES -->
    <div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">💎 GEMSTONE PRESCRIPTIONS</div>
      ${gemstones}
    </div>

    ${vastuHtml ? `<div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">&#129517; VASTU DIRECTIONS</div>
      ${vastuHtml}
    </div>` : ""}

    ${lifestyleHtml ? `<div style="margin-bottom:20px">
      <div style="font-size:11px;color:#5C3D73;letter-spacing:2px;margin-bottom:12px;font-weight:700">&#127807; LIFESTYLE PRACTICES</div>
      ${lifestyleHtml}
    </div>` : ""}

    <!-- JYOTISHI CTA -->
    <div style="background:linear-gradient(135deg,#1A0D2E,#1A0E1F);border-radius:10px;padding:20px;text-align:center;margin-bottom:20px">
      <div style="font-size:26px;margin-bottom:8px">🧙‍♂️</div>
      <div style="font-size:13px;color:#C084FC;font-weight:700;margin-bottom:6px">Have questions about your reading?</div>
      <div style="font-size:12px;color:#D9D3E3;margin-bottom:12px">Our Jyotishi can provide a personalised consultation</div>
      <a href="mailto:jyotish@bhagyakar.com" style="background:linear-gradient(135deg,#5C3D73,#C9C2D6);color:#1A0E1F;padding:10px 24px;border-radius:20px;text-decoration:none;font-size:12px;font-weight:700">✦ Ask Our Jyotishi ✦</a>
    </div>

  </div>

  <!-- FOOTER -->
  <div style="background:#1A0E1F;padding:18px 24px;text-align:center;border-top:1px solid rgba(201,194,214,0.15)">
    <div style="font-size:12px;color:#C9C2D6;margin-bottom:4px">✦ BhagyaKar ✦</div>
    <div style="font-size:11px;color:#9B90A8;line-height:1.7">This reading is for guidance and entertainment purposes only. Gemstone suggestions above are based only on the concerns you selected (or your overall reading) and traditional Vedic principles — they are not medical, financial, or professional advice. Please consult a certified gemologist or astrologer before purchasing or wearing any gemstone. BhagyaKar accepts no liability for outcomes, purchases, or decisions made based on this reading.<br/><br/>
    <a href="https://bhagyakar.com/terms.html" style="color:#9B90A8">Terms & Conditions</a> · <a href="https://bhagyakar.com/privacy.html" style="color:#9B90A8">Privacy Policy</a> · © 2026 BhagyaKar</div>
  </div>

</div>
</body></html>`;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", d => { size += d.length; if (size > 25 * 1024 * 1024) { reject(new Error("Request too large")); req.destroy(); return; } chunks.push(d); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function sendJSON(res, obj, status) {
  const str = JSON.stringify(obj);
  res.writeHead(status || 200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(str) });
  res.end(str);
}
function makeId() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }
// ── VEDIC TIMING (Vimshottari) FROM THE MOON'S POSITION AT BIRTH ─────────────
// The Moon's longitude is worked out with a compact version of Meeus' lunar series
// (good to about 0.01 degree), converted to the sidereal zodiac with the Lahiri ayanamsa.
// Birth time is taken as Indian Standard Time. If no birth time is given, noon is used
// and the result is marked approximate.
const DASHA_PLANETS = ["Ketu","Venus","Sun","Moon","Mars","Rahu","Jupiter","Saturn","Mercury"];
const DASHA_YEARS   = [7,20,6,10,7,18,16,19,17];
const YEAR_MS = 365.25 * 24 * 3600 * 1000;

// [D, M, M', F, coefficient in 1e-6 degree]
const MOON_LON_TERMS = [
  [0,0,1,0,6288774],[2,0,-1,0,1274027],[2,0,0,0,658314],[0,0,2,0,213618],[0,1,0,0,-185116],
  [0,0,0,2,-114332],[2,0,-2,0,58793],[2,-1,-1,0,57066],[2,0,1,0,53322],[2,-1,0,0,45758],
  [0,1,-1,0,-40923],[1,0,0,0,-34720],[0,1,1,0,-30383],[2,0,0,-2,15327],[0,0,1,2,-12528],
  [0,0,1,-2,10980],[4,0,-1,0,10675],[0,0,3,0,10034],[4,0,-2,0,8548],[2,1,-1,0,-7888],
  [2,1,0,0,-6766],[1,0,-1,0,-5163],[1,1,0,0,4987],[2,-1,1,0,4036],[2,0,2,0,3994],
  [4,0,0,0,3861],[2,0,-3,0,3665],[0,1,-2,0,-2689],[2,0,-1,2,-2602],[2,-1,-2,0,2390],
  [1,0,1,0,-2348],[2,-2,0,0,2236],[0,1,2,0,-2120],[0,2,0,0,-2069],[2,-2,-1,0,2048],
  [2,0,1,-2,-1773],[2,0,0,2,-1595],[4,-1,-1,0,1215],[0,0,2,2,-1110],[3,0,-1,0,-892],
  [2,1,1,0,-810],[4,-1,-2,0,759],[0,2,-1,0,-713],[2,2,-1,0,-700],[2,1,-2,0,691],
  [2,-1,0,-2,596],[4,0,1,0,549],[0,0,4,0,537],[4,-1,0,0,520],[1,0,-2,0,-487],
  [2,1,0,-2,-399],[0,0,2,-2,-381],[1,1,1,0,351],[3,0,-2,0,-340],[4,0,-3,0,330],
  [2,-1,2,0,327],[0,2,1,0,-323],[1,1,-1,0,299],[2,0,3,0,294]
];

function moonTropicalLongitude(jd) {
  const T = (jd - 2451545.0) / 36525;
  const rad = Math.PI / 180;
  const norm = x => ((x % 360) + 360) % 360;
  const Lp = norm(218.3164477 + 481267.88123421*T - 0.0015786*T*T + T*T*T/538841 - T*T*T*T/65194000);
  const D  = norm(297.8501921 + 445267.1114034*T  - 0.0018819*T*T + T*T*T/545868 - T*T*T*T/113065000);
  const M  = norm(357.5291092 + 35999.0502909*T   - 0.0001536*T*T + T*T*T/24490000);
  const Mp = norm(134.9633964 + 477198.8675055*T  + 0.0087414*T*T + T*T*T/69699 - T*T*T*T/14712000);
  const F  = norm(93.2720950  + 483202.0175233*T  - 0.0036539*T*T - T*T*T/3526000 + T*T*T*T/863310000);
  const A1 = norm(119.75 + 131.849*T), A2 = norm(53.09 + 479264.290*T);
  const E = 1 - 0.002516*T - 0.0000074*T*T;
  let sum = 0;
  for (const [d,m,mp,f,c] of MOON_LON_TERMS) {
    const arg = (d*D + m*M + mp*Mp + f*F) * rad;
    sum += c * (Math.abs(m)===1 ? E : Math.abs(m)===2 ? E*E : 1) * Math.sin(arg);
  }
  sum += 3958*Math.sin(A1*rad) + 1962*Math.sin((Lp-F)*rad) + 318*Math.sin(A2*rad);
  return norm(Lp + sum/1e6);
}
function lahiriAyanamsa(jd) { return 23.8531 + (jd - 2451545.0) / 365.25 * 0.013969; }
function julianDayFromMs(ms) { return ms / 86400000 + 2440587.5; }

// dob "YYYY-MM-DD", tob "HH:MM" (IST) or "" -> { birthMs, approx }
function parseBirthMoment(dob, tob) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dob||""));
  if (!m) return null;
  const t = /^(\d{1,2}):(\d{2})$/.exec(String(tob||"").trim());
  const hh = t ? Math.min(23, parseInt(t[1],10)) : 12, mm = t ? Math.min(59, parseInt(t[2],10)) : 0;
  const utc = Date.UTC(+m[1], +m[2]-1, +m[3], hh, mm) - (5.5*3600*1000); // IST -> UTC
  return { birthMs: utc, approx: !t };
}

const fmtMonYear = ms => new Date(ms).toLocaleDateString("en-IN", { month:"short", year:"numeric", timeZone:"Asia/Kolkata" });

// Returns { approx, mahas:[{planet,startMs,endMs,antars:[{planet,startMs,endMs}]}], current:{maha,antar,mahaEnds,remaining} }
function vimshottari(dob, tob, nowMs) {
  const bm = parseBirthMoment(dob, tob);
  if (!bm) return null;
  nowMs = nowMs || Date.now();
  const jd = julianDayFromMs(bm.birthMs);
  const sid = (((moonTropicalLongitude(jd) - lahiriAyanamsa(jd)) % 360) + 360) % 360;
  const span = 360 / 27;
  const nak = Math.floor(sid / span);
  const frac = (sid - nak*span) / span;
  let idx = nak % 9;
  let start = bm.birthMs - frac * DASHA_YEARS[idx] * YEAR_MS;
  const mahas = [];
  while (start < nowMs + 1) {
    const end = start + DASHA_YEARS[idx] * YEAR_MS;
    const antars = [];
    let s = start;
    for (let k = 0; k < 9; k++) {
      const a = (idx + k) % 9;
      const e = s + DASHA_YEARS[idx] * DASHA_YEARS[a] / 120 * YEAR_MS;
      antars.push({ planet: DASHA_PLANETS[a], startMs: s, endMs: e });
      s = e;
    }
    mahas.push({ planet: DASHA_PLANETS[idx], startMs: start, endMs: end, antars });
    start = end; idx = (idx + 1) % 9;
  }
  const cm = mahas[mahas.length-1];
  const ca = cm.antars.find(a => nowMs >= a.startMs && nowMs < a.endMs) || cm.antars[cm.antars.length-1];
  return {
    approx: bm.approx, birthMs: bm.birthMs, moonSidereal: sid,
    mahas,
    current: { maha: cm.planet, antar: ca.planet, mahaEnds: fmtMonYear(cm.endMs), antarEnds: fmtMonYear(ca.endMs),
               remaining: Math.round((cm.endMs - nowMs) / YEAR_MS * 10) / 10 }
  };
}

// Plain-text timeline of the PAST for the reading engine
function pastTimelineText(vim) {
  if (!vim) return "";
  const ageAt = ms => Math.max(0, Math.round((ms - vim.birthMs) / YEAR_MS * 10) / 10);
  const now = Date.now();
  const lines = [];
  for (const m of vim.mahas) {
    const end = Math.min(m.endMs, now);
    lines.push(`${m.planet} Mahadasha: ${fmtMonYear(Math.max(m.startMs, vim.birthMs))} to ${m.endMs > now ? "now" : fmtMonYear(m.endMs)} (age ${ageAt(Math.max(m.startMs, vim.birthMs))} to ${ageAt(end)})`);
    for (const a of m.antars) {
      if (a.endMs <= vim.birthMs || a.startMs >= now) continue;
      lines.push(`   ${m.planet}/${a.planet}: ${fmtMonYear(Math.max(a.startMs, vim.birthMs))} to ${a.endMs > now ? "now" : fmtMonYear(a.endMs)}`);
    }
  }
  return lines.join("\n");
}

// ── PAST EVENTS CHECK ─────────────────────────────────────
// The reading engine proposes 5 to 8 past milestones as age windows. Everything it returns is
// checked here before a customer sees it: sensible ages, allowed life areas, no death or
// lifespan or named disease, illness only ever as a "possible" phase.
const PAST_AREAS = ["Education","Career","Relocation or Travel","Relationship","Marriage","Children","Family","Finances","Property","Health","Spiritual"];
const PAST_AREAS_UNDER_18 = ["Education","Family","Relocation or Travel","Health","Spiritual"];
const PAST_BLOCKED = /\b(death|dead|die|dies|died|dying|deceased|passed away|passing|funeral|demise|bereave\w*|suicid\w*|accident\w*|lifespan|life span|cancer|tumou?r|fatal\w*|terminal\w*|stroke|heart attack|surgery)\b/i;

function cleanPastEvents(list, dob, age, approx) {  // each event must cite a mark seen on the palm
  if (!Array.isArray(list) || !dob || !isFinite(age)) return [];
  const birthYear = new Date(dob).getFullYear();
  const str = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
  const allowed = age < 18 ? PAST_AREAS_UNDER_18 : PAST_AREAS;
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const ageFrom = Math.round(Number(e.age_from)), ageTo = Math.round(Number(e.age_to));
    if (!isFinite(ageFrom) || !isFinite(ageTo) || ageFrom < 0 || ageTo < ageFrom || ageTo > age || ageTo - ageFrom > 6) continue;
    const area = allowed.find(a => a.toLowerCase() === str(e.area, 40).toLowerCase());
    if (!area) continue;
    let event = str(e.event, 280);
    const basis = str(e.basis, 200);
    const mark = str(e.mark, 160);
    if (event.length < 15 || mark.length < 8) continue;
    if (PAST_BLOCKED.test(event) || PAST_BLOCKED.test(basis) || PAST_BLOCKED.test(mark)) continue;
    if (area === "Health" && !/\b(possible|possibly|may|might|perhaps)\b/i.test(event)) event = "Possibly: " + event;
    out.push({
      age_from: ageFrom, age_to: ageTo,
      years: (birthYear + ageFrom) + " to " + (birthYear + ageTo),
      area, event, basis, mark,
      strength: (!approx && String(e.strength).toLowerCase() === "strong") ? "Strong" : "Moderate"
    });
  }
  out.sort((a, b) => a.age_from - b.age_from);
  return out.length >= 3 ? out.slice(0, 8) : [];  // too few well-founded events: show none
}

function pastEventsPrompt(age, approx, timelineText, todayStr, hasTwoHands) {
  const allowed = (age < 18 ? PAST_AREAS_UNDER_18 : PAST_AREAS).join(", ");
  return `
=== PAST EVENTS CHECK (the "palm_marks" and "past_events" fields) ===
Today is ${todayStr}. The customer will be asked to confirm each past event, so every statement must be anchored in something you can actually SEE on the palm.

STEP 1 - "palm_marks": list the 4 to 12 clearest marks you can really see (breaks, islands, chains, forks, crosses, stars, bars, sudden changes in depth or direction, branches, travel lines, marriage lines on the edge of the palm below the little finger). For each give: "hand" (${hasTwoHands ? '"main" or "other"' : '"main"'}), "line", "mark", and "age" (your estimate of the age at which that mark sits, using the traditional age scale). Age scale to use: along the fate line the wrist is about 0, the head line crossing about 35 and the heart line crossing about 49; along the life line, count from the start between thumb and index finger at about 0 and curve down towards the wrist, the middle of the curve is about 35 to 40; along the head and heart lines, from the thumb side start (0) to the little-finger edge (about 70 to 75). Marriage or relationship lines: count them and note any forks, breaks or islands. If a line is too faint or the photo too unclear to judge, do NOT list a mark for it. Never invent marks.
${hasTwoHands ? 'Two photos are given: the first is the MAIN hand (the one the person writes with: the life lived and built so far) and the second is the OTHER hand (what was inherited at birth). A mark seen on both hands is stronger. A mark only on the main hand usually shows a change the person made or met in life.' : 'Only one photo (the main hand) is given.'}

EXACT TIMING from the Moon's position at birth${approx ? " (birth time was NOT given, so these dates can be off by several years; rely more on the palm and use wider windows)" : ""}:
${timelineText}

STEP 2 - "past_events": write 4 to 8 entries about the PAST, each built from ONE mark in palm_marks. Rules:
- Each entry has an age window of ${approx ? "4 to 5" : "2 to 5"} years centred on the mark's age (age_from and age_to as whole numbers, age_to not above ${age}) and ONE life area chosen by what the mark means, not from a fixed order: fate line break or change = Career; island or chain on the heart line = Relationship (emotional phase); marriage lines = Relationship or Marriage, and their count tells how many major bonds; chain or island on the head line = Education (a study or heavy-thinking phase); break or island on the life line = Health (possible low-vitality phase) or Relocation or Travel when a travel line or branch is also present; sun line starting or rising = Finances or Career recognition; fork or branch rising = growth; branch dropping = a slowdown. Use only these life areas: ${allowed}.
- TIMING ANCHOR: life changes cluster where a new Mahadasha or Antardasha begins. When a mark's age is within 2 years of such a change in the timeline above, centre the window on that change and say so in "basis". Do not stretch a window to include a change that the mark does not support.
- The "mark" field must say exactly what you saw and where, in at most 20 words. The "basis" field says: palm mark, then the timing period covering those years, in at most 25 words.
- Do NOT follow a standard pattern (school, job, marriage, children). Write only what the marks support. If the marks support only 4 events, write 4. Marriage or Children events may appear ONLY when a marriage line, child line or related mark clearly supports them. If marriage lines suggest more than one significant bond, say so gently, for example "more than one important relationship phase".
- Include events from different parts of life only if marks exist there. Include at least one from the last 6 years only if a mark supports it.
- Health may appear ONLY as a possible phase and must use the word "possible" or "may", for example "a possible phase of low energy". Never name a disease.
- NEVER mention death, loss of a person, funerals, suicide, accidents, lifespan, surgery, cancer or any named disease.
- Do not invent names, places, employers or exact dates. Describe the kind of event in one plain sentence that the person can check.
- No negative absolutes. Neutral, respectful tone.
- strength is "Strong" when palm mark and timing agree${hasTwoHands ? " or the mark appears on both hands" : ""}, otherwise "Moderate".${approx ? ' Birth time is unknown, so use "Moderate" for every entry.' : ""}
`;
}

// ── FINGER AND PLANET CHECK ───────────────────────────────
const FINGER_STRENGTHS = ["Strong","Moderate","Weak","Cannot judge"];
function cleanFingerAnalysis(list, hasPrior) {
  if (!Array.isArray(list)) return [];
  const str = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
  const out = [];
  for (const f of list.slice(0, 5)) {
    if (!f || typeof f !== "object") continue;
    const finger = str(f.finger, 30), planet = str(f.planet, 40);
    if (!finger) continue;
    const seen = str(f.seen, 160), meaning = str(f.meaning, 220), fix = str(f.fix, 200);
    if (PAST_BLOCKED.test(seen + " " + meaning + " " + fix)) continue;
    const st = FINGER_STRENGTHS.find(x => x.toLowerCase() === str(f.strength, 20).toLowerCase()) || "Cannot judge";
    const ch = ["Improved","Same","Declined","New"].find(x => x.toLowerCase() === str(f.change, 20).toLowerCase()) || "";
    out.push({ finger, planet, strength: st, seen, meaning, fix, change: hasPrior ? ch : "" });
  }
  return out;
}
function fingerBlock(hasTwoHands, hasPrior) {
  return `
=== FINGER AND PLANET CHECK (the "finger_analysis" field) ===
Look carefully at the fingers of the main hand${hasTwoHands ? " and compare them with the other hand" : ""}. Give exactly 5 entries in this order: Index finger (Jupiter / Guru), Middle finger (Saturn / Shani), Ring finger (Sun / Surya), Little finger (Mercury / Budh), Thumb (will power and reasoning).
Judge by proportion, never by guessing: the index finger against the ring finger (shorter, equal or longer); where the tip of the little finger reaches against the top crease of the ring finger (above, level or below) and how low it is set on the palm; the middle finger is normally the longest; the shape of each tip; whether the three segments of the finger are balanced and how the horizontal creases across the segments look; whether a finger leans or bends towards its neighbour; the gaps between fingers; how the thumb is set and how far it opens.
If a fingertip is cut off by the photo edge, or the finger is hidden by a ring, bent or too blurred, say strength "Cannot judge" for it and write in "seen" what stopped you. Never invent.
For each entry give "strength" (Strong, Moderate, Weak or Cannot judge), "seen" (what you observe, at most 20 words), "meaning" (one plain sentence on what it indicates about that planet's area of life), and "fix" (one short practical suggestion for a Weak or Moderate planet, otherwise an empty string).
A suggestion in "fix" is required for every Weak planet.${hasPrior ? '\nThis is a progress reading: for each finger also give "change": "Improved", "Same" or "Declined" compared with the FINGER AND PLANET STRENGTHS in the previous reading, and say in "seen" what visibly changed. If the previous reading had no value for that finger, use "New". Remember that remedies and stones from the previous reading may be the reason for an improvement.' : ""}
`;
}

// Feedback on the past events: Yes / Partly / No per card, saved once per reading
const feedbackLimiter = new Map(); // ip -> { count, resetAt }
function feedbackAllowed(ip) {
  const now = Date.now();
  const e = feedbackLimiter.get(ip);
  if (!e || now > e.resetAt) { feedbackLimiter.set(ip, { count: 1, resetAt: now + 3600000 }); return true; }
  e.count++;
  return e.count <= 120;
}

async function handlePastFeedback(req, res) {
  const origin = req.headers.origin || "", referer = req.headers.referer || "";
  if (origin && !ALLOWED_ORIGINS.some(o => origin.startsWith(o) || referer.startsWith(o))) { sendJSON(res, { error: "Unauthorised origin" }, 403); return; }
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (!feedbackAllowed(ip)) { sendJSON(res, { error: "Too many requests" }, 429); return; }
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { sendJSON(res, { error: "Invalid request" }, 400); return; }
  const recordId = String(body.recordId || "");
  if (!/^[A-Za-z0-9_\-]{4,64}$/.test(recordId) || !Array.isArray(body.answers) || body.answers.length < 1 || body.answers.length > 8) { sendJSON(res, { error: "Invalid request" }, 400); return; }
  const answers = body.answers.map(a => (a === "yes" || a === "partly" || a === "no") ? a : "");
  const yes = answers.filter(a => a === "yes").length, partly = answers.filter(a => a === "partly").length, no = answers.filter(a => a === "no").length;
  const known = DB.readings.some(r => r.id === recordId);
  let email = null, dbKnown = false;
  if (dbPool) {
    try {
      const [rows] = await dbPool.query("SELECT email FROM readings WHERE id=? LIMIT 1", [recordId]);
      if (rows.length) { dbKnown = true; email = rows[0].email || null; }
    } catch (e) { console.error("past-feedback lookup failed:", e.message); }
  }
  if (!known && !dbKnown) { sendJSON(res, { error: "Reading not found" }, 404); return; }
  if (dbPool) {
    try {
      await dbPool.query(
        "INSERT INTO past_feedback (record_id, email, answers, total, yes_count, partly_count, no_count, approx, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) " +
        "ON DUPLICATE KEY UPDATE answers=VALUES(answers), total=VALUES(total), yes_count=VALUES(yes_count), partly_count=VALUES(partly_count), no_count=VALUES(no_count), updated_at=VALUES(updated_at)",
        [recordId, email, answers.map(a => a ? a[0] : "-").join(""), answers.length, yes, partly, no, body.approx ? 1 : 0, new Date(), new Date()]
      );
    } catch (e) { console.error("past-feedback save failed:", e.message); sendJSON(res, { error: "Could not save" }, 500); return; }
  }
  sendJSON(res, { ok: true });
}

function calcAge(dob) {
  const b = new Date(dob), n = new Date();
  let y = n.getFullYear() - b.getFullYear();
  if (n.getMonth() - b.getMonth() < 0 || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) y--;
  return y;
}
function calcDashaSimple(dob) {
  const planets = ["Ketu","Venus","Sun","Moon","Mars","Rahu","Jupiter","Saturn","Mercury"];
  const years   = [7,20,6,10,7,18,16,19,17];
  const b = new Date(dob), now = new Date();
  const ageYrs = (now - b) / (1000*60*60*24*365.25);
  const bf = (b.getMonth()*30 + b.getDate()) / 365;
  let cum = (bf*120)%120, idx = 0;
  while (cum > years[idx]) { cum -= years[idx]; idx = (idx+1)%9; }
  let elapsed = ageYrs, ci = idx, rem = years[idx] - cum;
  if (elapsed < rem) {
    const e = new Date(now.getTime() + rem*365.25*24*3600*1000);
    return { maha:planets[ci], antar:planets[(ci+1)%9], mahaEnds:e.toLocaleDateString("en-IN",{month:"short",year:"numeric"}), remaining:Math.round(rem*10)/10 };
  }
  elapsed -= rem; ci = (ci+1)%9;
  while (elapsed > years[ci]) { elapsed -= years[ci]; ci = (ci+1)%9; }
  const remaining = years[ci] - elapsed;
  const mahaEnds = new Date(now.getTime() + remaining*365.25*24*3600*1000);
  return { maha:planets[ci], antar:planets[(ci+1)%9], mahaEnds:mahaEnds.toLocaleDateString("en-IN",{month:"short",year:"numeric"}), remaining:Math.round(remaining*10)/10 };
}
// Current period for the customer: real Vedic timing when it can be worked out, otherwise the old simple method
function calcDasha(dob, tob) {
  try { const v = vimshottari(dob, tob); if (v) return Object.assign({}, v.current, { approx: v.approx }); }
  catch (e) { console.error("Vedic timing failed, using simple timing:", e.message); }
  return calcDashaSimple(dob);
}
function getStage(age) {
  if (age<=12) return "Child (0-12)";
  if (age<=18) return "Teenager (13-18)";
  if (age<=25) return "Young Adult (19-25)";
  if (age<=45) return "Working Professional (26-45)";
  if (age<=60) return "Middle Age (46-60)";
  return "Senior (60+)";
}

function callClaude(messages, maxTokens, systemPrompt) {
  const body = JSON.stringify({ model:"claude-opus-4-5", max_tokens:maxTokens||8000, system:systemPrompt||undefined, messages });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname:"api.anthropic.com", path:"/v1/messages", method:"POST",
      headers:{ "Content-Type":"application/json","x-api-key":API_KEY,"anthropic-version":"2023-06-01","Content-Length":Buffer.byteLength(body) }
    }, res => {
      const parts = [];
      res.on("data", d => parts.push(d));
      res.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
          if (data.error) return reject(new Error(data.error.message));
          const block = (data.content||[]).find(b=>b.type==="text");
          resolve(block ? block.text : "");
        } catch(e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function analyzePalm(imageData, mediaType, name, dob, gender, concerns, engine, priorReadingSummary, tob, extra) {
  extra = extra || {};
  const hasTwoHands = !!extra.imageData2;
  const mainHand = extra.writingHand === "left" ? "left" : "right";
  const age   = dob ? calcAge(dob) : 35;
  let vim = null;
  if (dob) { try { vim = vimshottari(dob, tob); } catch (e) { console.error("Vedic timing failed:", e.message); } }
  const dasha = vim ? vim.current : (dob ? calcDashaSimple(dob) : { maha:"Saturn", antar:"Jupiter", mahaEnds:"2028", remaining:2 });
  const wantPast = !!(vim && !priorReadingSummary && age >= 8);
  const approx = !!(vim && vim.approx);
  const todayStr = new Date().toLocaleDateString("en-IN", { day:"numeric", month:"long", year:"numeric" });
  const pastBlock = (wantPast ? pastEventsPrompt(age, approx, pastTimelineText(vim), todayStr, hasTwoHands) : "") + fingerBlock(hasTwoHands, !!priorReadingSummary);
  const stage = getStage(age);
  const concernsText = concerns && concerns.length > 0 ? `Primary concerns: ${concerns.join(", ")}.` : "";

  console.log("Reading:", name, "| Age:", age, "| Stage:", stage, "| Dasha:", dasha.maha, "-", dasha.antar);

  const bookKnowledge = engine === 'hasta' || engine === 'both' ? `

=== ANCIENT TEXTS — RULES FROM 35 PALMISTRY BOOKS ===
Apply ALL of the following rules from Cheiro, Frith, Jaquin, Saint-Germain, Indian Palmistry (Mrs J.B. Dale 1895), Benham and 29 other books in the collection:

${ANCIENT_TEXTS_KNOWLEDGE}
=== END ANCIENT TEXTS ===
` : `

=== CLASSICAL VEDIC READING ===
Apply standard Samudrik Shastra rules: 7 hand types, all palm lines, all 7 mounts, thumb reading, special markings (fish, lotus, trident, star, square, triangle, cross, island, grille).
Use Vimshottari Dasha correlation for timing all predictions.
`;

  const progressInstructions = priorReadingSummary ? `

=== THIS IS A PROGRESS READING — A RETURNING CUSTOMER ===
This person has used BhagyaKar before. Their previous reading is summarized below. Today's date is used to judge which of their earlier predicted time windows have now passed.

PREVIOUS READING SUMMARY:
${priorReadingSummary}

For this new reading, you MUST:
1. In "overall_energy", begin by briefly acknowledging this is a follow-up reading and noting what has visibly changed in the new palm photo compared to what was described before (line depth, new markings, mount development, etc).
2. For any of the previous reading's predictions or Shubh Lagna windows whose time window has already passed (compare to today's date), explicitly say in "overall_energy" or the relevant "problems"/"predictions" entry whether the palm now shows signs consistent with that prediction having occurred, partially occurred, or not occurred — be honest and grounded in what the new palm actually shows, don't just assume the old prediction came true.
3. Frame new "predictions" and "shubh_lagnas" as what comes NEXT, building on (not repeating) the previous reading.
4. Keep all other JSON fields in the same format as a normal reading, just weave the comparison into the existing fields as described above. The finger_analysis field carries a "change" value for each finger.
` : "";

  const SYSTEM = `You are a master Vedic palmist combining Samudrik Shastra with Vimshottari Dasha.
${bookKnowledge}${progressInstructions}
PERSON: ${name||"the person"}, Age: ${age}, DOB: ${dob||"unknown"}, Gender: ${gender||"not specified"}
LIFE STAGE: ${stage}
CURRENT DASHA: ${dasha.maha} Mahadasha (ends ${dasha.mahaEnds}, ${dasha.remaining} years remaining), ${dasha.antar} Antardasha
${concernsText}

LIFE STAGE FOCUS:
${age<=12?"Focus on talents, health, academic path. No career marriage property or finance advice.":
  age<=18?"Focus on education stream, college path, early relationships. No career or property advice.":
  age<=25?"Focus on first job, career direction, financial independence, early relationships.":
  age<=45?"Focus on career progression, property, marriage, children, financial growth, foreign opportunities, business, hidden enemies.":
  age<=60?"Focus on career recovery or peak, property, marriage stability, health, retirement planning, family conflicts, legacy.":
  "Focus on health, family harmony, grandchildren, property distribution, spiritual growth, legacy."}

PALM READING INSTRUCTIONS:
1. Study every visible feature: Life Line, Heart Line, Head Line, Fate Line, Sun Line, Health Line, Marriage Lines, all 7 mounts, hand shape, thumb, fingers, markings
2. Rate each major line quality from 1-10 based on clarity, depth, and length
3. Cross-reference palm events with Dasha timeline — where palm matches Dasha = CONFIRMED prediction
4. Give SPECIFIC month and year predictions — not vague
5. For problems: identify exactly when they started (age and year) and when they will resolve
6. Use ONLY plain ASCII-safe text in JSON string values — NO Hindi/Sanskrit script, NO smart/curly quotes (‘’“”), NO em-dashes (—), NO en-dashes (–). Use straight apostrophes (') and hyphens (-) only. Violating this will break JSON parsing.
7. Respond with ONLY a valid JSON object — nothing before or after
8. All date windows must be in the FUTURE (except the past_events field, which is about the past) — current year is 2026

JSON structure — include ALL fields exactly as shown:
{
  "hand_type": "detailed hand type description",
  "dominant_mount": "which mount is most developed and what it means",
  "line_quality": {
    "heartLine": "whole number 1-10 judged from THIS palm only",
    "headLine": "whole number 1-10 judged from THIS palm only",
    "lifeLine": "whole number 1-10 judged from THIS palm only",
    "fateLine": "whole number 1-10 judged from THIS palm only",
    "sunLine": "whole number 1-10 judged from THIS palm only (use 1-3 if the line is faint or absent)"
  },
  "overall_energy": "honest 2-3 sentence overall reading",
  "lucky_period": "Month Year to Month Year",
  "life_stage_reading": "specific reading for this age and stage",
  "dasha_summary": "what current dasha means for this specific person",
  "afflicted_planet": "${dasha.maha}",
  "shubh_lagnas": [
    {"number":1,"window":"Month Year to Month Year","probability":"High","what_will_happen":"specific prediction","remedy_before":"remedy to do before window opens","if_missed":"next window timing"},
    {"number":2,"window":"Month Year to Month Year","probability":"Medium","what_will_happen":"prediction","remedy_before":"remedy","if_missed":"fallback"},
    {"number":3,"window":"Month Year to Month Year","probability":"Certain","what_will_happen":"prediction","remedy_before":"remedy","if_missed":"later window"}
  ],
  "predictions": [
    {"category":"Career Stabilization","icon":"briefcase","current_situation":"current career status from palm","primary_window":"Month Year to Month Year","line_evidence":"which line shows this"},
    {"category":"Financial Recovery","icon":"money","current_situation":"current financial status","primary_window":"Month Year to Month Year","line_evidence":"which line shows this"},
    {"category":"Property Matters","icon":"home","current_situation":"property situation","primary_window":"Month Year to Month Year","line_evidence":"line evidence"},
    {"category":"Relationship Harmony","icon":"heart","current_situation":"relationship status","primary_window":"Month Year to Month Year","line_evidence":"line evidence"},
    {"category":"Health and Vitality","icon":"health","current_situation":"health status","primary_window":"Month Year to Month Year","line_evidence":"line evidence"}
  ],
  "problems": [
    {"area":"Finance","title":"Financial Instability and Cash Flow Stress","issue":"specific problem description","severity":"significant","line_source":"Fate Line, weakened Mercury Mount","deep_dive":"deeper insight connecting palm to dasha","dasha_connection":"how current dasha relates","started_when":"Around age X, approximately YEAR-YEAR","resolution":"When and how this resolves"},
    {"area":"Business","title":"Business Partnership Challenges","issue":"specific problem","severity":"significant","line_source":"palm line","deep_dive":"insight","dasha_connection":"connection","started_when":"approximate start","resolution":"resolution timing"},
    {"area":"Health","title":"Health and Energy Concerns","issue":"specific problem","severity":"moderate","line_source":"line","deep_dive":"insight","dasha_connection":"connection","started_when":"approximate start","resolution":"resolution"},
    {"area":"Relationships","title":"Relationship and Communication Gaps","issue":"specific problem","severity":"moderate","line_source":"Heart Line","deep_dive":"insight","dasha_connection":"connection","started_when":"approximate start","resolution":"resolution"}
  ],
  "remedies": [
    {"for":"finance","type":"Mantra","remedy":"specific mantra text","timing":"Every Friday before 10 AM","planet_target":"Venus"},
    {"for":"protection","type":"Ritual","remedy":"specific ritual","timing":"Every Thursday morning","planet_target":"Jupiter"},
    {"for":"health","type":"Lifestyle","remedy":"specific practice","timing":"Daily morning","planet_target":"Sun"},
    {"for":"prosperity","type":"Charity","remedy":"specific charity action","timing":"Every Sunday and Thursday","planet_target":"Jupiter"}
  ],
  "gemstones": [
    {"stone":"yellow_sapphire","title":"Yellow Sapphire (Pukhraj)","reason":"specific reason connected to dasha and palm","planet":"Jupiter","wear_on":"Index finger, right hand","weight":"4-5 carats","metal":"Gold","day_to_wear":"Thursday morning during Jupiter hora","test_first":"no","mantra":"Om Gram Greem Graum Sah Gurave Namah 108 times before wearing"},
    {"stone":"diamond","title":"Diamond (Heera)","reason":"specific reason","planet":"Venus","wear_on":"Middle finger, right hand","weight":"0.5 to 1 carat","metal":"Platinum or White Gold","day_to_wear":"Friday morning after sunrise","test_first":"yes","mantra":"Om Shum Shukraya Namah 108 times before wearing"}
  ],
  "vastu": [
    {"direction":"Sleeping Direction","compass":"South","en":"specific advice about sleeping direction connected to dasha"},
    {"direction":"Work Desk","compass":"East","en":"specific work desk direction advice"},
    {"direction":"Prayer and Meditation","compass":"Northeast","en":"specific prayer corner advice"},
    {"direction":"Wealth Activation Zone","compass":"North","en":"specific north zone advice"},
    {"direction":"Main Entrance Energy","compass":"North or East","en":"specific entrance advice"}
  ],
  "lifestyle": [
    {"title":"Morning Surya Namaskar","en":"specific morning practice description","frequency":"Daily","best_time":"Sunrise, between 6:00-7:00 AM"},
    {"title":"Saturday Fasting and Service","en":"specific Saturday practice","frequency":"Every Saturday","best_time":"Sunrise to sunset"},
    {"title":"Evening Gratitude Practice","en":"specific evening practice","frequency":"Daily","best_time":"Before 9:00 PM"},
    {"title":"Diet and Health Practice","en":"specific dietary advice","frequency":"Daily","best_time":"With each meal"}
  ],
  "positive_signs": [
    {"en":"first specific positive sign from actual palm observation"},
    {"en":"second positive sign"},
    {"en":"third positive sign"},
    {"en":"fourth positive sign"}
  ]
}

Include ALL sections. All dates must be future dates after June 2026, except inside past_events. Keep each text field under 60 words. Do NOT add any fields beyond those specified.`;

  const imgBlocks = [
    { type:"text", text: hasTwoHands ? `Photo 1: the MAIN hand (${mainHand} hand, the hand the person writes with).` : `The photo is the person's ${mainHand} hand (the hand they write with).` },
    { type:"image", source:{ type:"base64", media_type:mediaType||"image/jpeg", data:imageData } }
  ];
  if (hasTwoHands) {
    imgBlocks.push({ type:"text", text:`Photo 2: the OTHER hand (${mainHand === "left" ? "right" : "left"} hand, showing what was inherited at birth).` });
    imgBlocks.push({ type:"image", source:{ type:"base64", media_type:extra.mediaType2||"image/jpeg", data:extra.imageData2 } });
  }
  const messages = [{
    role: "user",
    content: [
      ...imgBlocks,
      { type:"text", text:`Analyze this palm for ${name||"the person"} (age ${age}, ${stage}). Current Dasha: ${dasha.maha} Mahadasha ending ${dasha.mahaEnds}. Return ONLY the JSON object.` }
    ]
  }];

  // The palm-marks, past-events and finger analysis run as a second request at the same time as the main reading,
  // so the customer waits for the slower of the two, not for both added together.
  const prevFingers = priorReadingSummary ? ((String(priorReadingSummary).match(/FINGER AND PLANET STRENGTHS:[^\n]*/) || [""])[0]) : "";
  const INSIGHT_SYSTEM = `You are a master Vedic palmist (Samudrik Shastra). Read only what is visible in the photo(s). Return ONLY one JSON object, no other text.
PERSON: ${name||"the person"}, Age: ${age}, Gender: ${gender||"not specified"}
${pastBlock}
${prevFingers ? "PREVIOUS READING: " + prevFingers + "\n" : ""}
JSON structure:
{${wantPast ? `
  "palm_marks": [
    {"hand":"main","line":"fate line","mark":"what you see","age":28}
  ],
  "past_events": [
    {"age_from":26,"age_to":30,"area":"Career","mark":"the palm mark this is based on and where","event":"one plain sentence","basis":"Palm: ...; Timing: ...","strength":"Strong"}
  ],` : ""}
  "finger_analysis": [
    {"finger":"Little finger","planet":"Mercury (Budh)","strength":"Strong or Moderate or Weak or Cannot judge","seen":"what you see, at most 20 words","meaning":"one plain sentence","fix":"one short suggestion, or empty"${priorReadingSummary ? ',"change":"Improved or Same or Declined or New"' : ""}}
  ]
}
Use plain ASCII text only. Keep every text field short.`;
  const insightMessages = [{ role:"user", content:[ ...imgBlocks, { type:"text", text:`Analyze this palm for ${name||"the person"} (age ${age}). Return ONLY the JSON object.` } ] }];
  const insightPromise = (extra.skipInsights ? Promise.resolve(null) : callClaude(insightMessages, 4500, INSIGHT_SYSTEM))
    .then(t => {
      if (t === null) return null;
      const cleaned = String(t).replace(/```json\s*/gi,"").replace(/```\s*/g,"");
      const i = cleaned.indexOf("{"), j = cleaned.lastIndexOf("}");
      if (i < 0 || j <= i) return null;
      return JSON.parse(cleaned.slice(i, j + 1).replace(/[\u2018\u2019]/g,"'").replace(/[\u201C\u201D]/g,"\"").replace(/\u2014/g,"--").replace(/\u2013/g,"-").replace(/[\x00-\x1F\x7F]/g," "));
    })
    .catch(e => { console.error("[insights] failed:", e.message); return null; });

  const [raw, insights] = await Promise.all([callClaude(messages, 8000, SYSTEM), insightPromise]);

  let text = raw.replace(/```json\s*/gi,"").replace(/```\s*/g,"");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start===-1||end===-1) throw new Error("No JSON in AI response: "+raw.slice(0,200));

  let slice = text.slice(start, end+1);

  // Allow ALL Unicode — only strip control characters (except tab/newline/CR which become spaces)
  // This fixes JSON parse failures caused by ₹, —, curly quotes, Sanskrit chars etc.
  let safe = "";
  for (let i=0;i<slice.length;i++) {
    const c = slice.charCodeAt(i);
    if (c===9||c===10||c===13) safe += " ";       // tab/newline → space
    else if (c<32) continue;                       // other control chars → strip
    else safe += slice[i];                         // everything else including Unicode → keep
  }

  // Fix trailing commas, smart quotes, and common JSON issues
  safe = safe
    .replace(/,(\s*[}\]])/g,"$1")               // trailing commas
    .replace(/[\u2018\u2019]/g,"'")              // smart single quotes → straight
    .replace(/[\u201C\u201D]/g,"\"")            // smart double quotes → straight
    .replace(/\u2014/g,"--")                      // em-dash → --
    .replace(/\u2013/g,"-");                      // en-dash → -

  let result;
  try {
    result = JSON.parse(safe);
  } catch(parseErr) {
    // Last resort: try to extract and re-parse with more aggressive cleaning
    console.error("JSON parse failed, attempting recovery. Error at:", parseErr.message);
    const cleaned = safe
      .replace(/[\x00-\x1F\x7F]/g," ")         // strip all remaining control chars
      .replace(/,\s*}/g,"}")                       // trailing commas before }
      .replace(/,\s*]/g,"]");                      // trailing commas before ]
    result = JSON.parse(cleaned);
  }
  if (insights && typeof insights === "object") {
    if (Array.isArray(insights.palm_marks)) result.palm_marks = insights.palm_marks;
    if (Array.isArray(insights.past_events)) result.past_events = insights.past_events;
    if (Array.isArray(insights.finger_analysis)) result.finger_analysis = insights.finger_analysis;
  }
  // Line scores must be real numbers from this palm, never a default
  if (result.line_quality && typeof result.line_quality === "object") {
    for (const k of ["heartLine","headLine","lifeLine","fateLine","sunLine"]) {
      const n = Math.round(Number(result.line_quality[k]));
      result.line_quality[k] = isFinite(n) ? Math.min(10, Math.max(1, n)) : null;
    }
  }
  if (Array.isArray(result.palm_marks)) result.palm_marks = result.palm_marks.slice(0, 14).map(m => ({ hand: String(m && m.hand || "").slice(0, 8), line: String(m && m.line || "").slice(0, 40), mark: String(m && m.mark || "").slice(0, 120), age: Number(m && m.age) || null }));
  result.two_hands = hasTwoHands;
  result.finger_analysis = cleanFingerAnalysis(result.finger_analysis, !!priorReadingSummary);
  const rawPast = Array.isArray(result.past_events) ? result.past_events.length : 0;
  result.past_events = wantPast ? cleanPastEvents(result.past_events, dob, age, approx) : [];
  if (wantPast) console.log("[past-events] asked=yes concerns=" + ((concerns && concerns.length) || 0) + " returned=" + rawPast + " kept=" + result.past_events.length + " marks=" + ((result.palm_marks && result.palm_marks.length) || 0));
  result.timing = vim ? { current: vim.current, approx: vim.approx } : null;
  result._meta = { name, age, dob, gender, stage, dasha, concerns };
  return result;
}

async function handleRequest(req, res) {
  cors(res, req);
  if (req.method==="OPTIONS") { res.writeHead(204); res.end(); return; }
  const url = new URL("http://x"+req.url).pathname;

  if (req.method==="GET" && url==="/") {
    const f = path.join(__dirname,"index.html");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"}); res.end(h); }
    else { res.writeHead(200,{"Content-Type":"text/html"}); res.end("<h1>BhagyaKar running.</h1>"); }
    return;
  }
  if (req.method==="GET" && url==="/health") { sendJSON(res,{status:"ok",hasKey:!!API_KEY}); return; }

  if (req.method==="GET" && url==="/terms.html") {
    const f = path.join(__dirname,"terms.html");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"}); res.end(h); }
    else { res.writeHead(404,{"Content-Type":"text/plain"}); res.end("Terms page not found"); }
    return;
  }

  if (req.method==="GET" && url==="/privacy.html") {
    const f = path.join(__dirname,"privacy.html");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"}); res.end(h); }
    else { res.writeHead(404,{"Content-Type":"text/plain"}); res.end("Privacy page not found"); }
    return;
  }

  if (req.method==="GET" && url==="/about.html") {
    const f = path.join(__dirname,"about.html");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"}); res.end(h); }
    else { res.writeHead(404,{"Content-Type":"text/plain"}); res.end("About page not found"); }
    return;
  }

  if (req.method==="GET" && url==="/llms.txt") {
    const f = path.join(__dirname,"llms.txt");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/plain;charset=utf-8"}); res.end(h); }
    else { res.writeHead(404,{"Content-Type":"text/plain"}); res.end("llms.txt not found"); }
    return;
  }

  if (req.method==="GET" && url==="/admin") {
    const f = path.join(__dirname,"admin.html");
    if (fs.existsSync(f)) { const h=fs.readFileSync(f); res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"}); res.end(h); }
    else { res.writeHead(404,{"Content-Type":"text/plain"}); res.end("Admin page not found"); }
    return;
  }

  // ── CREATE RAZORPAY ORDER ──────────────────────────────
  if (req.method==="POST" && url==="/create-order") {
    if (!RZP_KEY_ID) { sendJSON(res,{error:"Payment not configured"},500); return; }
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch(e) { /* no body is fine — defaults to full price */ }
    const { email, isProgress, engine, type } = body;

    // ── Personal consultation (₹499): only for customers who already have a reading ──
    if (type === "consult") {
      const has = await customerHasReading(email);
      if (has === null) { sendJSON(res,{error:"We could not verify your reading just now. Please try again in a few minutes.",verifyFailed:true},503); return; }
      if (!has) { sendJSON(res,{error:"Personal consultations are available after your first reading. Please use the same email address you used for your reading.",needsReading:true},403); return; }
      try {
        const order = await createRazorpayOrder(CONSULT_PRICE, CONSULT_LABEL, { engine: "consult" });
        sendJSON(res, { orderId: order.id, amount: order.amount, currency: order.currency, keyId: RZP_KEY_ID });
      } catch(e) {
        console.error("Create consultation order failed:", e.message);
        sendJSON(res, {error: "Could not create payment order"}, 500);
      }
      return;
    }

    let amount = READING_PRICE;
    let productLabel = "BhagyaKar Palm Reading";
    let progressApplied = false;
    if (engine === 'hasta') { amount = READING_PRICE_HASTA; productLabel = "BhagyaKar Ancient Texts Reading"; }
    else if (engine === 'both') { amount = READING_PRICE_BOTH; productLabel = "BhagyaKar Compare Both Reading"; }
    if (isProgress && email && dbPool) {
      try {
        const [rows] = await dbPool.query("SELECT id FROM readings WHERE email=? LIMIT 1", [email]);
        if (rows.length) {
          progressApplied = true;
          if (engine === 'hasta') { amount = PROGRESS_READING_PRICE_HASTA; productLabel = "BhagyaKar Ancient Texts Progress Reading"; }
          else if (engine === 'both') { amount = PROGRESS_READING_PRICE_BOTH; productLabel = "BhagyaKar Compare Both Progress Reading"; }
          else { amount = PROGRESS_READING_PRICE; productLabel = "BhagyaKar Progress Reading"; }
        }
        // If no prior reading exists for this email, silently charge full price — the discount only applies to genuine returning customers
      } catch(e) { console.error("Progress-reading price check failed, defaulting to full price:", e.message); }
    }
    try {
      const order = await createRazorpayOrder(amount, productLabel, { engine: normaliseEngine(engine), progress: progressApplied ? "1" : "0" });
      sendJSON(res, { orderId: order.id, amount: order.amount, currency: order.currency, keyId: RZP_KEY_ID });
    } catch(e) {
      console.error("Create order failed:", e.message);
      sendJSON(res, {error: "Could not create payment order"}, 500);
    }
    return;
  }

  // ── VERIFY PAYMENT ─────────────────────────────────────
  if (req.method==="POST" && url==="/verify-payment") {
    try {
      const body = JSON.parse(await readBody(req));
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;
      const valid = await verifyRazorpayPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature);
      if (!valid) { sendJSON(res,{error:"Payment verification failed"},400); return; }
      // Store verified payment
      sendJSON(res, { success: true, paymentId: razorpay_payment_id });
    } catch(e) {
      sendJSON(res, {error: "Verification error"}, 500);
    }
    return;
  }

  if (req.method==="POST" && url==="/read-palm") {
    // ── ORIGIN GUARD ──
    const origin = req.headers.origin || "";
    const referer = req.headers.referer || "";
    const originOk = ALLOWED_ORIGINS.some(o => origin.startsWith(o) || referer.startsWith(o));
    if (origin && !originOk) {
      sendJSON(res,{error:"Unauthorised origin"},403); return;
    }
    // ── RATE LIMIT GUARD ──
    const clientIp = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (!checkRateLimit(clientIp)) {
      sendJSON(res,{error:"Too many requests. Maximum 3 readings per day per user. Please try again tomorrow."},429); return;
    }
    if (!API_KEY) { console.error("Server misconfigured: reading engine key not set"); sendJSON(res,{error:GENERIC_ERROR},500); return; }
    let body;
    try { body=JSON.parse(await readBody(req)); } catch(e) { sendJSON(res,{error:"Invalid request"},400); return; }
    const {imageData,mediaType,name,dob,gender,concerns,engine:engineIn,userEmail,paymentId,isProgress,reviewCode,timeOfBirth,imageData2,mediaType2,writingHand}=body;
    const extra = { imageData2: (typeof imageData2==="string" && imageData2.length>1000) ? imageData2 : "", mediaType2: /^image\/(jpeg|png|webp)$/.test(String(mediaType2||"")) ? mediaType2 : "image/jpeg", writingHand: writingHand==="left" ? "left" : "right" };
    const tob = /^\d{1,2}:\d{2}$/.test(String(timeOfBirth||"").trim()) ? String(timeOfBirth).trim() : "";
    // ── REVIEWER ACCESS CODE (app store review only) ──
    let usingReviewCode = false;
    if (reviewCode) {
      const rc = await checkReviewCode(reviewCode);
      if (!rc.ok) { sendJSON(res,{error:rc.error},rc.status); return; }
      usingReviewCode = true;
    }
    const engine = usingReviewCode ? 'classical' : engineIn;
    // Verify payment if Razorpay is configured
    if (RZP_KEY_ID && !paymentId && !usingReviewCode) { sendJSON(res,{error:"Payment required"},402); return; }
    if (!imageData) { sendJSON(res,{error:"No image"},400); return; }

    // ── PAYMENT MUST BE REAL, FOR THIS READING TYPE, AND UNUSED ──
    let claimedPaymentId = null;
    let delivered = false;
    if (RZP_KEY_ID && !usingReviewCode) {
      const pc = await checkReadingPayment(paymentId, engine);
      if (!pc.ok) { sendJSON(res,{error:pc.error,...(pc.verifyFailed?{verifyFailed:true}:{})},pc.status); return; }
      const claim = await claimReadingPayment(paymentId, userEmail);
      if (claim === "used") {
        sendJSON(res,{error:"A reading has already been started for this payment. Please check your email (including spam) in a few minutes. If it does not arrive, contact jyotish@bhagyakar.com with your payment ID: "+paymentId},409); return;
      }
      if (claim === "error") {
        sendJSON(res,{error:"We could not start your reading just now. Your payment is safe. Please try again in a few minutes.",verifyFailed:true},503); return;
      }
      claimedPaymentId = paymentId;
    }
    try {
      // ── If this is a progress reading, fetch the customer's most recent prior reading for comparison ──
      let priorReadingSummary = null;
      if (isProgress && userEmail && dbPool) {
        try {
          const [rows] = await dbPool.query("SELECT reading_json, concerns, created_at FROM readings WHERE email=? ORDER BY created_at DESC LIMIT 1", [userEmail]);
          if (rows.length) {
            const prev = JSON.parse(rows[0].reading_json||"{}");
            const prevDate = new Date(rows[0].created_at).toLocaleDateString("en-IN",{day:"numeric",month:"long",year:"numeric"});
            priorReadingSummary = `Reading date: ${prevDate}
Hand type: ${prev.hand_type||""}
Overall: ${prev.overall_energy||""}
Dasha: ${prev.dasha_summary||""}
Lucky period: ${prev.lucky_period||""}
Shubh Lagna windows: ${(prev.shubh_lagnas||[]).map(l=>`${l.window}: ${l.what_will_happen}`).join(" | ")}
Predictions: ${(prev.predictions||[]).map(p=>`${p.category}: ${p.current_situation} (window: ${p.primary_window})`).join(" | ")}
Problems noted: ${(prev.problems||[]).map(p=>`${p.title||p.area}: ${p.issue} (resolution: ${p.resolution||""})`).join(" | ")}
FINGER AND PLANET STRENGTHS: ${(prev.finger_analysis||[]).map(f=>`${f.finger} (${f.planet}): ${f.strength}`).join("; ")||"not recorded"}
Remedies and stones given: ${(prev.remedies||[]).map(r=>r.remedy||"").slice(0,4).join(" | ")} ${(prev.gemstones||[]).map(g=>g.title||g.stone||"").join(", ")}`;
          }
        } catch(e) { console.error("Could not fetch prior reading for progress comparison:", e.message); }
      }

      let reading, hrReadingResult = null;
      if (engine === 'both') {
        const [classicalReading, hastaReading] = await Promise.all([
          analyzePalm(imageData,mediaType,name,dob,gender,concerns,'classical',priorReadingSummary,tob,extra),
          analyzePalm(imageData,mediaType,name,dob,gender,concerns,'hasta',priorReadingSummary,tob,Object.assign({},extra,{skipInsights:true}))
        ]);
        reading = classicalReading;
        hrReadingResult = hastaReading;
      } else {
        reading = await analyzePalm(imageData,mediaType,name,dob,gender,concerns,engine,priorReadingSummary,tob,extra);
      }
      const record = { id:makeId(),name:name||"Anonymous",dob:dob||"",age:dob?calcAge(dob):0,gender:gender||"",concerns:concerns||[],status:"completed",createdAt:new Date().toISOString(),readingData:reading };
      DB.readings.push(record);
      sendJSON(res,{reading,hrReading:hrReadingResult,recordId:record.id});
      delivered = true;

      // ── SAVE TO PERSISTENT DATABASE (so the admin console can look this customer up later) ──
      if (dbPool && userEmail) {
        dbPool.query(
          "INSERT INTO readings (id, email, name, dob, gender, concerns, reading_json, palm_image_base64, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
          [record.id, userEmail, record.name, record.dob, record.gender, JSON.stringify(concerns||[]), JSON.stringify(reading), imageData, new Date()]
        ).catch(e => console.error("Failed to save reading to database:", e.message));
      }

      // ── SEND READING EMAIL (async, don't block response) ──
      const age = dob ? calcAge(dob) : 0;
      const stage = age<=12?"Child (0-12)":age<=18?"Teenager (13-18)":age<=25?"Young Adult (19-25)":age<=45?"Working Professional (26-45)":age<=60?"Middle Age (46-60)":"Senior (60+)";
      const dasha = dob ? calcDasha(dob, tob) : null;
      const emailHtml = buildReadingEmail(name||"Friend", age, stage, concerns||[], dasha, reading);
      const subject = "Your BhagyaKar Reading — " + (name||"Friend") + " ✦";
      // Send to user if they provided email
      if (userEmail && userEmail.includes("@")) {
        sendEmail(userEmail, subject, emailHtml)
          .then(()=>console.log("Reading email sent to", userEmail))
          .catch(e=>console.error("Email to user FAILED:", e.message, e.stack));
      }
      // Always send copy to admin
      sendEmail(ADMIN_EMAIL, "[COPY] " + subject, emailHtml)
        .catch(e=>console.error("Admin email FAILED:", e.message, e.stack));
    } catch(e) {
      // Log the REAL error for you, but never leak vendor/internal details to the customer
      console.error("Reading generation failed:", e.message, e.stack);
      // If the reading was never delivered, give the payment back so it can be used for a retry
      if (claimedPaymentId && !delivered) await releaseReadingPayment(claimedPaymentId);
      sendJSON(res,{error:GENERIC_ERROR},500);
    }
    return;
  }

  if (req.method==="POST" && url==="/past-feedback") { await handlePastFeedback(req, res); return; }

  if (req.method==="POST" && url==="/ask-jyotishi") {
    let body;
    try { body=JSON.parse(await readBody(req)); } catch(e) { sendJSON(res,{error:"Invalid body"},400); return; }
    const {name,email,question,readingContext,razorpay_order_id,razorpay_payment_id,razorpay_signature}=body;
    if(!name||!email||!question){ sendJSON(res,{error:"Missing fields"},400); return; }
    if(!razorpay_order_id||!razorpay_payment_id||!razorpay_signature){
      sendJSON(res,{error:"The personal consultation fee must be paid before your question is sent.",paymentRequired:true},402); return;
    }
    const cleanEmail = String(email).trim().slice(0,255);
    const cleanName = String(name).trim().slice(0,200);
    const cleanQuestion = String(question).trim().slice(0,2000);
    const cleanContext = String(readingContext||"").slice(0,2000);

    // 1. Only customers who already have a reading (matched by email)
    const has = await customerHasReading(cleanEmail);
    if (has === null) { sendJSON(res,{error:"We could not verify your reading just now. Please try again in a few minutes.",verifyFailed:true},503); return; }
    if (!has) { sendJSON(res,{error:"Personal consultations are available after your first reading. Please use the same email address you used for your reading.",needsReading:true},403); return; }

    // 2. The payment must be genuine: valid signature, and Razorpay confirms a completed ₹499 payment for this order
    let sigOk = false;
    try { sigOk = await verifyRazorpayPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature); } catch(e) { sigOk = false; }
    if (!sigOk) { sendJSON(res,{error:"Payment verification failed. If money was deducted, please contact jyotish@bhagyakar.com with your payment ID: "+razorpay_payment_id},400); return; }
    let pay = null;
    try { pay = await razorpayRequest("GET","/payments/"+encodeURIComponent(razorpay_payment_id)); }
    catch(e) { console.error("Consultation payment lookup failed:", e.message); sendJSON(res,{error:"We could not confirm your payment just now. Please contact jyotish@bhagyakar.com with your payment ID: "+razorpay_payment_id,verifyFailed:true},503); return; }
    if (!pay || pay.order_id !== razorpay_order_id || pay.amount !== CONSULT_PRICE || pay.currency !== CURRENCY || !["captured","authorized"].includes(pay.status)) {
      console.error("Consultation payment did not match expectations:", JSON.stringify({id:razorpay_payment_id,status:pay&&pay.status,amount:pay&&pay.amount,order:pay&&pay.order_id}));
      sendJSON(res,{error:"We could not confirm a ₹499 consultation payment. If money was deducted, please contact jyotish@bhagyakar.com with your payment ID: "+razorpay_payment_id},400); return;
    }

    // 3. One consultation per payment (a retry of the same payment by the same customer is accepted quietly)
    try {
      await dbPool.query(
        "INSERT INTO consult_requests (payment_id, order_id, email, name, question, reading_context, amount, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        [razorpay_payment_id, razorpay_order_id, cleanEmail, cleanName, cleanQuestion, cleanContext, pay.amount, "new", new Date()]
      );
    } catch(e) {
      if (e && e.code === "ER_DUP_ENTRY") {
        try {
          const [r] = await dbPool.query("SELECT email FROM consult_requests WHERE payment_id=? LIMIT 1", [razorpay_payment_id]);
          if (r.length && String(r[0].email).toLowerCase() === cleanEmail.toLowerCase()) { sendJSON(res,{success:true,message:"Question received"}); return; }
        } catch(_) {}
        sendJSON(res,{error:"This payment has already been used for a consultation."},409); return;
      }
      console.error("Failed to save consultation request:", e.message);
      sendJSON(res,{error:"We could not record your request. Please contact jyotish@bhagyakar.com with your payment ID: "+razorpay_payment_id},500); return;
    }

    console.log("=== PAID JYOTISHI CONSULTATION ===");
    console.log("From:", cleanName, "<"+cleanEmail+">", "Payment:", razorpay_payment_id);

    const notifyHtml = `
      <div style="font-family:Georgia,serif;padding:16px">
        <h2 style="color:#5C3D73">New Paid Consultation Request (₹499)</h2>
        <p><b>Name:</b> ${escHtml(cleanName)}<br/><b>Email:</b> ${escHtml(cleanEmail)}</p>
        <p><b>Question:</b><br/>${escHtml(cleanQuestion).replace(/\n/g,"<br/>")}</p>
        <p><b>Reading Context:</b><br/>${escHtml(cleanContext||"Not provided").replace(/\n/g,"<br/>")}</p>
        <p style="color:#888;font-size:12px">Payment confirmed: ₹499 · Payment ID ${escHtml(razorpay_payment_id)} · Order ID ${escHtml(razorpay_order_id)}. Reply to the customer at ${escHtml(cleanEmail)} to answer or schedule the session.</p>
      </div>`;
    try {
      await sendEmail(ADMIN_EMAIL, "BhagyaKar Paid Consultation — " + cleanName, notifyHtml);
    } catch(emailErr) {
      console.error("Consultation notification email failed (request is saved in the database):", emailErr.message);
    }

    sendJSON(res,{success:true,message:"Question received"});
    return;
  }

  if (req.method==="GET" && url==="/admin/stats") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    const today=new Date().toDateString();
    const byStage={},byEngine={samudrik:0,hasta:0,both:0};
    DB.readings.forEach(r=>{
      const s=r.age<=12?"Child":r.age<=18?"Teenager":r.age<=25?"Young Adult":r.age<=45?"Working Professional":r.age<=60?"Middle Age":"Senior";
      byStage[s]=(byStage[s]||0)+1;
    });
    sendJSON(res,{totalReadings:DB.readings.length,todayReadings:DB.readings.filter(r=>new Date(r.createdAt).toDateString()===today).length,completedReadings:DB.readings.filter(r=>r.status==="completed").length,byLifeStage:byStage});
    return;
  }

  if (req.method==="GET" && url==="/admin/readings") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    sendJSON(res,{readings:DB.readings.map(r=>({id:r.id,name:r.name,dob:r.dob,age:r.age,gender:r.gender,concerns:r.concerns,status:r.status,createdAt:r.createdAt,handType:r.readingData?.hand_type||"",problemCount:(r.readingData?.problems||[]).length})).reverse()});
    return;
  }

  // ── ADMIN: look up a customer's full reading history by email ──
  if (req.method==="GET" && url==="/admin/customer-history") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    if (!dbPool) { sendJSON(res,{error:"Database not configured"},500); return; }
    const email = new URL("http://x"+req.url).searchParams.get("email");
    if (!email) { sendJSON(res,{error:"Email required"},400); return; }
    try {
      const [rows] = await dbPool.query(
        "SELECT id, name, dob, gender, concerns, created_at FROM readings WHERE email=? ORDER BY created_at DESC",
        [email]
      );
      const [notes] = await dbPool.query(
        "SELECT id, note, created_at FROM consultation_notes WHERE email=? ORDER BY created_at DESC",
        [email]
      );
      sendJSON(res, { readings: rows, notes });
    } catch(e) {
      console.error("customer-history failed:", e.message);
      sendJSON(res,{error:"Lookup failed"},500);
    }
    return;
  }

  // ── ADMIN: full detail of one past reading (including the palm photo) ──
  if (req.method==="GET" && url==="/admin/reading-full") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    if (!dbPool) { sendJSON(res,{error:"Database not configured"},500); return; }
    const id = new URL("http://x"+req.url).searchParams.get("id");
    if (!id) { sendJSON(res,{error:"id required"},400); return; }
    try {
      const [rows] = await dbPool.query("SELECT * FROM readings WHERE id=?", [id]);
      if (!rows.length) { sendJSON(res,{error:"Not found"},404); return; }
      const r = rows[0];
      sendJSON(res, {
        id:r.id, email:r.email, name:r.name, dob:r.dob, gender:r.gender,
        concerns: JSON.parse(r.concerns||"[]"),
        reading: JSON.parse(r.reading_json||"{}"),
        palmImage: r.palm_image_base64 ? "data:image/jpeg;base64,"+r.palm_image_base64 : null,
        createdAt: r.created_at
      });
    } catch(e) {
      console.error("reading-full failed:", e.message);
      sendJSON(res,{error:"Lookup failed"},500);
    }
    return;
  }

  // ── ADMIN: ask the reading engine a question about a specific customer, using their stored reading as context ──
  if (req.method==="POST" && url==="/admin/ask-ai") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    if (!dbPool) { sendJSON(res,{error:"Database not configured"},500); return; }
    let body;
    try { body = JSON.parse(await readBody(req)); } catch(e) { sendJSON(res,{error:"Invalid request"},400); return; }
    const { email, question } = body;
    if (!email || !question) { sendJSON(res,{error:"email and question required"},400); return; }
    try {
      const [rows] = await dbPool.query("SELECT * FROM readings WHERE email=? ORDER BY created_at DESC LIMIT 1", [email]);
      if (!rows.length) { sendJSON(res,{error:"No reading found for this customer"},404); return; }
      const r = rows[0];
      const reading = JSON.parse(r.reading_json||"{}");
      const concerns = JSON.parse(r.concerns||"[]");

      const contextSummary = `
Customer: ${r.name}, DOB: ${r.dob}
Concerns selected: ${concerns.join(", ")||"General"}
Hand type: ${reading.hand_type||""}
Overall reading: ${reading.overall_energy||""}
Dasha summary: ${reading.dasha_summary||""}
Lucky period: ${reading.lucky_period||""}
Key problems identified: ${(reading.problems||[]).map(p=>`${p.title||p.area}: ${p.issue}`).join(" | ")}
Predictions: ${(reading.predictions||[]).map(p=>`${p.category}: ${p.current_situation} (${p.primary_window})`).join(" | ")}
Shubh Lagna windows: ${(reading.shubh_lagnas||[]).map(l=>`${l.window}: ${l.what_will_happen}`).join(" | ")}
Remedies suggested: ${(reading.remedies||[]).map(r=>r.remedy).join(" | ")}
Gemstones suggested: ${(reading.gemstones||[]).map(g=>g.title||g.stone).join(", ")}
`.trim();

      const SYSTEM = `You are helping a Vedic astrologer (Jyotishi) prepare a spoken answer for a customer on a live video call, using ONLY the customer's own stored reading below as context. Answer the customer's specific question directly and concisely, in a warm, professional tone the astrologer can read aloud or paraphrase. Do not invent new predictions beyond what is consistent with their existing reading. If their question can't be answered from this context, say so honestly and suggest what the astrologer might ask the customer to clarify.

CUSTOMER'S STORED READING:
${contextSummary}`;

      const answer = await callClaude([{ role:"user", content: question }], 800, SYSTEM);
      sendJSON(res, { answer, customerName: r.name, readingDate: r.created_at });
    } catch(e) {
      console.error("admin ask-ai failed:", e.message);
      sendJSON(res,{error:"Could not generate an answer right now"},500);
    }
    return;
  }

  // ── ADMIN: save a note from a consultation call ──
  if (req.method==="POST" && url==="/admin/notes/add") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    if (!dbPool) { sendJSON(res,{error:"Database not configured"},500); return; }
    let body;
    try { body = JSON.parse(await readBody(req)); } catch(e) { sendJSON(res,{error:"Invalid request"},400); return; }
    const { email, note } = body;
    if (!email || !note) { sendJSON(res,{error:"email and note required"},400); return; }
    try {
      await dbPool.query("INSERT INTO consultation_notes (email, note, created_at) VALUES (?,?,?)", [email, note, new Date()]);
      sendJSON(res, { success:true });
    } catch(e) {
      console.error("add note failed:", e.message);
      sendJSON(res,{error:"Could not save note"},500);
    }
    return;
  }

  // ── ADMIN: insert one harmless test reading, for verifying the console works without a real payment ──
  if (req.method==="POST" && url==="/admin/seed-test-data") {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    if (!dbPool) { sendJSON(res,{error:"Database not configured"},500); return; }
    try {
      const fakeReading = {
        overall_energy: "This is a test reading to confirm the admin console works.",
        hand_type: "Square Hand",
        lucky_period: "January 2027 to March 2027",
        dasha_summary: "Test dasha summary for verification purposes.",
        problems: [], predictions: [], shubh_lagnas: [], remedies: [], gemstones: []
      };
      await dbPool.query(
        "INSERT INTO readings (id, email, name, dob, gender, concerns, reading_json, palm_image_base64, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ["test-"+Date.now(), "test@example.com", "Test Customer", "1990-01-01", "male", JSON.stringify(["Career & Job"]), JSON.stringify(fakeReading), null, new Date()]
      );
      sendJSON(res, { success:true, message: "Test reading added for test@example.com" });
    } catch(e) {
      console.error("seed-test-data failed:", e.message);
      sendJSON(res,{error:"Could not seed test data: "+e.message},500);
    }
    return;
  }

  if (req.method==="GET" && url.startsWith("/admin/reading")) {
    if ((req.headers["authorization"]||"")!==`Bearer ${ADMIN_PASS}`) { sendJSON(res,{error:"Unauthorized"},401); return; }
    const id=new URL("http://x"+req.url).searchParams.get("id");
    const record=DB.readings.find(r=>r.id===id);
    if (!record) { sendJSON(res,{error:"Not found"},404); return; }
    sendJSON(res,record);
    return;
  }

  sendJSON(res,{error:"Not found"},404);
}

// ── REVIEWER ACCESS CODE ──────────────────────────────────
// Set REVIEW_CODE (and optionally REVIEW_MAX_USES, uses per 30 days) on the server. Gives a limited number
// of free classical readings to app store reviewers. Never stored in the code.
const REVIEW_MAX_USES = parseInt(process.env.REVIEW_MAX_USES || process.env.REVIEW_CODE_MAX_USES || "15", 10) || 15;
let reviewUsesMemory = 0;
async function checkReviewCode(code) {
  const valid = ((process.env.REVIEW_CODE || "") + "," + (process.env.REVIEW_ACCESS_CODES || "")).split(",").map(x=>x.trim()).filter(Boolean);
  const given = String(code).trim();
  const crypto = require("crypto");
  const match = valid.some(v => v.length === given.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(given)));
  if (!match) return { ok:false, status:403, error:"That access code is not valid." };
  try {
    if (dbPool) {
      const [rows] = await dbPool.query("SELECT COUNT(*) AS n FROM review_code_uses WHERE created_at > ?", [new Date(Date.now() - 30*24*60*60*1000)]);
      if (Number(rows[0].n) >= REVIEW_MAX_USES) return { ok:false, status:403, error:"This access code has reached its limit." };
      await dbPool.query("INSERT INTO review_code_uses (created_at) VALUES (?)", [new Date()]);
    } else {
      if (reviewUsesMemory >= REVIEW_MAX_USES) return { ok:false, status:403, error:"This access code has reached its limit." };
      reviewUsesMemory++;
    }
  } catch(e) {
    console.error("Review code check failed:", e.message);
    return { ok:false, status:503, error:"Please try again in a few minutes." };
  }
  return { ok:true };
}

// ── DATA RETENTION (DPDP) ─────────────────────────────────
// A customer's stored data is erased 12 months after their LAST reading.
// Runs once a day. Set RETENTION_DRY_RUN=1 to only log what would be deleted.
const RETENTION_MONTHS = 12;

async function runRetentionCleanup(pool, now, dryRun) {
  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - RETENTION_MONTHS);
  const out = { customers: 0, readings: 0, notes: 0, consults: 0, pastFeedback: 0, orphanNotes: 0, orphanConsults: 0, orphanFeedback: 0, anonymousReadings: 0 };
  if (!pool) return out;

  // 1. Customers whose most recent reading is older than the cutoff
  const [stale] = await pool.query(
    "SELECT email FROM readings WHERE email IS NOT NULL AND email<>'' GROUP BY email HAVING MAX(created_at) < ?", [cutoff]);
  out.customers = stale.length;
  for (const row of stale) {
    const email = row.email;
    if (dryRun) continue;
    const [r1] = await pool.query("DELETE FROM readings WHERE email=?", [email]);
    const [r2] = await pool.query("DELETE FROM consultation_notes WHERE email=?", [email]);
    const [r3] = await pool.query("DELETE FROM consult_requests WHERE email=?", [email]);
    const [r4] = await pool.query("DELETE FROM past_feedback WHERE email=?", [email]);
    // Keep the payment id (so it can never be reused) but remove the email
    await pool.query("UPDATE reading_payments SET email=NULL WHERE email=?", [email]);
    out.readings += r1.affectedRows || 0; out.notes += r2.affectedRows || 0; out.consults += r3.affectedRows || 0; out.pastFeedback += r4.affectedRows || 0;
  }

  // 2. Readings with no email, older than the cutoff
  const [c4] = await pool.query("SELECT COUNT(*) AS n FROM readings WHERE (email IS NULL OR email='') AND created_at < ?", [cutoff]);
  out.anonymousReadings = Number(c4[0].n) || 0;
  if (!dryRun && out.anonymousReadings) await pool.query("DELETE FROM readings WHERE (email IS NULL OR email='') AND created_at < ?", [cutoff]);

  // 3. Old notes / consultation requests belonging to emails that have no reading left
  const orphan = "created_at < ? AND (email IS NULL OR email='' OR email NOT IN (SELECT email FROM readings WHERE email IS NOT NULL))";
  const [c5] = await pool.query("SELECT COUNT(*) AS n FROM consultation_notes WHERE " + orphan, [cutoff]);
  const [c6] = await pool.query("SELECT COUNT(*) AS n FROM consult_requests WHERE " + orphan, [cutoff]);
  const [c7] = await pool.query("SELECT COUNT(*) AS n FROM past_feedback WHERE " + orphan, [cutoff]);
  out.orphanNotes = Number(c5[0].n) || 0; out.orphanConsults = Number(c6[0].n) || 0; out.orphanFeedback = Number(c7[0].n) || 0;
  if (!dryRun) {
    if (out.orphanNotes) await pool.query("DELETE FROM consultation_notes WHERE " + orphan, [cutoff]);
    if (out.orphanConsults) await pool.query("DELETE FROM consult_requests WHERE " + orphan, [cutoff]);
    if (out.orphanFeedback) await pool.query("DELETE FROM past_feedback WHERE " + orphan, [cutoff]);
    // 4. Same cutoff for the in-memory copy
    DB.readings = DB.readings.filter(r => new Date(r.createdAt) >= cutoff);
  }
  return out;
}

function startRetentionJob() {
  const dry = process.env.RETENTION_DRY_RUN === "1";
  const run = async () => {
    if (!dbPool) return;
    try {
      const res = await runRetentionCleanup(dbPool, new Date(), dry);
      console.log("[retention]" + (dry ? " DRY RUN" : "") + " " + JSON.stringify(res));
    } catch (e) { console.error("[retention] failed:", e.message); }
  };
  setTimeout(run, 2 * 60 * 1000);
  setInterval(run, 24 * 60 * 60 * 1000);
}

http.createServer(handleRequest).listen(PORT,()=>{
  console.log(`BhagyaKar server on port ${PORT} | Model: claude-opus-4-5 | Key: ${API_KEY?"OK":"MISSING"}`);
  initDB().then(startRetentionJob);
});

// ── ANCIENT TEXTS KNOWLEDGE BASE ─────────────────────────────
// Extracted from 35 palmistry books in your Google Drive collection
// Sources: Cheiro (Palmistry for All), Practical Palmistry (Frith),
// Scientific Palmistry (Jaquin), Study of Palmistry (Saint-Germain),
// Indian Palmistry (Mrs J.B. Dale 1895), Benham, and others

const ANCIENT_TEXTS_KNOWLEDGE = `
=== HAND TYPES — FROM CHEIRO AND FRITH ===
ELEMENTARY HAND: Short thick fingers, heavy palm, little or no Fate Line. Materialistic nature, low imagination. In Indian tradition: indicates a life of physical labour and struggle.
SQUARE HAND (Earth): Square-tipped fingers, practical nature. Love of order, punctuality, respect for authority. Most common in businessmen and government servants. Fate Line usually clear and straight.
SPATULATE HAND (Fire): Splay-tipped fingers, active and energetic, self-reliant. Always must be doing something. Good for entrepreneurs and builders. Fate Line often broken — career changes.
CONIC HAND (Water): Rounded artistic fingers, impulsive, imaginative, love of beauty. Easily influenced by surroundings. In Indian tradition: artistic, emotional, prone to multiple relationships.
PHILOSOPHIC HAND (Air): Knotted joints, long fingers, analytical mind. Questions everything. Independent thinker. Rare but produces scholars, judges, philosophers.
PSYCHIC HAND: Very long pointed fingers, small delicate palm. Idealistic, spiritual, impractical in business. In Vedic tradition: indicates past life merit and spiritual gifts.
MIXED HAND: Combination of types. Most common. Read dominant features only.

THUMB — CHEIRO RULE: Thumb reading = 30% of total reading weight. Never skip thumb.
- Large strong thumb: Strong will, determination, leadership. Career success through persistence.
- Small weak thumb: Led by others, difficulty completing projects, emotional decisions over rational.
- Clubbed thumb: Violent temper when provoked. Exercise caution in predictions about anger.
- Supple-jointed thumb bending back: Extravagant, generous to fault, adaptable. Financial leakage.
- Firm-jointed thumb straight: Stubborn, careful with money, reliable in commitments.
- First phalange (nail joint) long: Strong willpower, determination, can overcome obstacles.
- Second phalange (logic joint) long: Excellent reasoning, diplomatic, good advisor.
- Mount of Venus (ball of thumb) full and developed: Strong vitality, family devotion, passionate nature, love of music and beauty. In Indian tradition: strong life force, protective ancestors.
- Mount of Venus flat or absent: Cold nature, selfish, difficulty giving or receiving love.

=== LINE OF LIFE — PRECISE RULES ===
FROM CHEIRO: Line of Life runs over the great Palmer Arch blood vessel — directly connected to heart, stomach, vital organs.
- Long, clear, deep: Long life, good constitution, recovery from illness. In Indian tradition: strong ancestral blessings.
- Chained or linked: Poor health, weak digestion, low vitality throughout life.
- Broad and shallow: More muscular strength than willpower. Robust but not resilient under mental strain.
- Fine and deep: Strong nervous energy, willpower, mental resilience. Brain workers.
- Starts high near Jupiter: Ambitious, driven, great control over oneself.
- Starts low from Mars: Quarrelsome, rebellious in youth, quick temper.
- Curves widely into palm: Strong vitality, passionate nature, good health, longevity.
- Hugs thumb tightly, narrow Venus: Delicate constitution, cold nature, less life force.
- Break in Life Line — key rule: Break where one side begins before other ends = major change in life circumstances, not death. If break is clean with square protective mark nearby = danger but survival.
- Island on Life Line: Period of illness or serious difficulty. Duration shown by length of island.
- Ascending lines from Life Line toward Jupiter: Periods of ambition fulfilled, advancement.
- Ascending lines from Life Line toward Saturn: Periods of hardship turned to wisdom.
- Ascending lines from Life Line toward Apollo: Creative success, recognition, financial gain.
- Lines descending from Life Line: Losses, setbacks, energy drain at that age.
TIMING ON LIFE LINE: Start at thumb base. Age 35 is roughly middle of the arc. Age 70 is near wrist.

=== LINE OF HEAD — MOST IMPORTANT LINE, CHEIRO ===
"The Line of Head is like the needle in the compass — without it you cannot read the direction of the subject."
- Clear, deep, fine: Excellent mental clarity, concentration. Academic and professional success.
- Broad and pale: Vacillating nature, lack of concentration, easily distracted.
- Starts inside Life Line (close to thumb): Over-sensitive, nervous, quarrelsome over trifles.
- Starts joined to Life Line: Cautious, undervalues own abilities, needs encouragement. Artists and creative people.
- Starts separated from Life Line (open gap): Quick judgment, mental independence, excellent for leadership and public life.
- Runs straight across palm: Practical, materialistic, business-minded, money-conscious.
- Slopes toward Luna mount: Imaginative, creative, romantic, literary talent. Writers, artists.
- Slopes steeply to wrist: Extreme imagination, morbid tendencies, risk of mental health challenges.
- Forked ending: Diplomacy, ability to see both sides. Excellent for negotiators and lawyers.
- Islands on Head Line: Mental strain, headaches at the age those islands appear.
- Island under Saturn finger: Severe headaches, melancholy tendencies at that age.
- Island under Apollo finger: Eye weakness, vision problems at that period.
- Break in Head Line: Mental crisis, change of thinking, sometimes recovery leads to new career.
- Head Line curves up to Mercury at end: Growing desire for money in later years.
- Head and Heart Lines merged into one line: Simian line — extreme intensity of purpose, great focus, sometimes difficulty distinguishing emotion from logic.

=== LINE OF HEART — EMOTIONAL AND HEALTH ===
- Long, clear, curves to Jupiter: Strong capacity for love, faithful, idealistic in relationships. Marriage lasting.
- Ends between Jupiter and Saturn: Hard-working in love, must earn affection, love through service.
- Short Heart Line: Practical about relationships, less emotional, not cold-hearted.
- Chained Heart Line: Inconstancy, multiple attractions, emotional instability. IN INDIAN TRADITION: many relationships across lifetimes, karmic debts in love.
- Breaks in Heart Line: Heartbreak at age of break. Under Saturn = fatalistic ending. Under Apollo = romantic disappointment with artistic or creative person.
- Heart Line droops to Head Line: Mind controls heart, makes logical decisions in love, sometimes cold.
- No Heart Line: Selfishness, difficulty with lasting relationships. Rare sign.
- Lines rising from Heart Line: Good friendships, liked by many, popular socially.
- Lines falling from Heart Line: Disappointments in love, emotional drain.
PHYSICAL: Heart Line also shows physical heart condition. Indentations = minor heart weakness, not disease. Breaks = palpitations or emotional shock.

=== LINE OF FATE (SATURN LINE) — DESTINY ===
FROM CHEIRO: "The Fate Line undoubtedly appears to indicate at least the main events of one's career."
- Rises from wrist clearly to Saturn with Sun Line present: Outstanding luck, brilliance, success — the best combination.
- Rises from Life Line: Success by personal merit, no help from family or luck. Hard early life.
- Rises from Luna Mount: Career influenced heavily by others, especially opposite sex. Changeable destiny.
- Rises from center of palm late: Difficult early life, self-made success from middle age onward.
- Faint or barely visible: Materialistic person who rebels against the idea of Fate. Success only through own effort.
- No Fate Line: Colourless life, nothing very particular, drifts without clear purpose.
- Break in Fate Line where new line begins before old ends: Complete change of career or life path — usually positive if new line is strong.
- Island on Fate Line: Loss, difficulty, scandal at age of island. In Plain of Mars = financial loss.
- Fate Line stopped by Heart Line: Career ruined by affections placed badly, love over career.
- Fate Line stopped by Head Line: Career damaged by own stupidity or poor judgment.
- Fate Line sends branch to Jupiter: Power, command, authority. High position from that age.
- Fate Line sends branch to Apollo: Wealth, fame, recognition from that age.
- Fate Line sends branch to Mercury: Business success, scientific achievement from that age.
- Double Fate Line: Two parallel careers, double life, or inherited wealth alongside earned career.

=== SUN LINE (APOLLO LINE) — SUCCESS AND RECOGNITION ===
- Present and clear: Public recognition, fame, artistic success, financial comfort through talent.
- Absent: Success possible but without fame or recognition. Ordinary life even with hard work.
- Short Sun Line appearing late in palm: Recognition comes late in life, after 50.
- Rising from Luna Mount: Success through public appeal, arts, entertainment.
- Rising from Fate Line: Success connected directly to career path.
- Rising from Head Line: Success through intelligence and mental effort.
- Rising from Heart Line: Success through social connections and emotional intelligence.
- Star on Sun Line: Sudden fame, brilliant success. One of the best marks.
- Island on Sun Line: Scandal, loss of reputation at age of island.

=== MARRIAGE AND RELATIONSHIP LINES ===
FROM CHEIRO (confirmed by Indian tradition):
- Marriage lines on Mercury edge: Each deep line = significant relationship.
- Long clear line: Long lasting committed relationship.
- Short faint line: Brief relationship or attraction only.
- Line curves downward: Partner may die before subject.
- Fork at beginning: Separation or delay before marriage.
- Fork at end: Divorce or permanent separation.
- Island on marriage line: Unhappy period in marriage, separation, infidelity.
- Cross on marriage line: Serious obstacle to marriage.
- Marriage line touches or cuts Heart Line: Marriage causes emotional pain.
INDIAN TRADITION — ADDITIONAL: Lines on Luna mount rising toward Mercury = foreign marriage or partner from different culture or religion.

=== SPECIAL MARKINGS — INDIAN AND VEDIC TRADITION ===
STAR: Brilliant success in whichever mount or line it appears. On Jupiter = powerful leadership position. On Apollo = sudden fame. On Luna = psychic gifts. On Saturn = fatalistic event.
SQUARE: Protection and preservation. A square surrounding a break in any line = escape from danger. Square on Life Line = protection during illness. Square on Fate Line = protection in career crisis.
TRIANGLE: Mental gift, special talent. Triangle on Jupiter = political skill. Triangle on Apollo = artistic genius. Triangle on Mercury = scientific ability.
CROSS: Always externally caused, never self-created (Cheiro rule). On Jupiter = lucky cross, fortunate love. On Saturn = fatalistic cross, danger. On Apollo = disappointment in art or love. On Mercury = dishonesty or deceit.
ISLAND: Weakness, difficulty, or scandal wherever found. Always read the duration by the length.
CIRCLE: Very rare. On Sun mount = brilliant success. On other mounts = unfortunate.
GRILLE: Excess of negative qualities of that mount. On Venus = excessive passion. On Jupiter = excessive pride. On Moon = excessive fantasy.
FISH MARK (Indian tradition): Exceptional fortune in business, spiritual protection. Usually found near Luna mount or wrist.
LOTUS MARK (Indian tradition): Spiritual attainment, divine protection, exceptional wisdom.
TRIDENT (Indian tradition): Triple blessing — one branch to Jupiter, one to Apollo, one to Saturn = simultaneous success in power, art and wisdom.
BRACELET LINES (Rascettes): Three clear bracelets = long life (70+ years), good fortune overall. First bracelet chained = health challenges. First bracelet rises into palm = difficult childbirth for women.

=== MOUNTS — DETAILED INTERPRETATIONS ===
MOUNT OF VENUS (base of thumb): Vitality, family love, passion, music, sensuality.
- Full and firm: Strong life force, warm-hearted, protective of family, musical.
- Flat: Cold, selfish, difficulty with intimacy.
- Excessive, soft, rayed: Uncontrolled passion, sensuality, jealousy.
IN VEDIC CORRELATION: Venus mount = Venus planet. Strong Venus mount + Venus Mahadasha = period of material abundance, relationships, luxury.

MOUNT OF JUPITER (under index finger): Ambition, leadership, religion, authority.
- Well-developed: Leadership qualities, ambition to rise, religious inclination, commanding presence.
- Flat: Careless of duties, lacks ambition, poor social manners.
- Excessive: Arrogance, tyranny, ostentatious display.
VEDIC: Jupiter mount + Jupiter Mahadasha = expansion, wisdom, marriage timing.

MOUNT OF SATURN (under middle finger): Fate, wisdom through suffering, solitude, agriculture.
- Prominent: Melancholy, love of solitude, wisdom through hardship, taste for mining or agriculture.
- Absent: Careless nature, no sense of fatality, sometimes fortunate as Saturn does not burden them.
- Excessive: Morbid depression, fear of death, tendency to suicide.
VEDIC: Saturn mount + Saturn Mahadasha = period of karmic clearing, discipline, delayed rewards.

MOUNT OF APOLLO/SUN (under ring finger): Art, wealth, beauty, fame, happiness.
- Developed: Sunny temperament, artistic taste, charitable, desire to shine socially.
- Absent: Aimless life, no artistic appreciation, insignificant existence.
- Excessive: Vanity, extravagance, boastfulness.
VEDIC: Sun mount + Sun Antardasha = period of authority, government dealings, health of father.

MOUNT OF MERCURY (under little finger): Business, intellect, medicine, communication.
- Developed: Quick mind, business aptitude, eloquence, intelligence.
- Absent: Failure in business, negative existence.
- Excessive: Dishonesty, cunning, fraud.
VEDIC: Mercury mount + Mercury Mahadasha = period of communication, business, younger siblings.

MOUNT OF MARS (side of hand): Courage, resistance, military virtue.
- Upper Mars (under Mercury): Mental courage, moral bravery, calm in danger.
- Lower Mars (under Jupiter): Physical courage, aggression, fighting spirit.
- Both well-developed: True hero quality, excellent soldier, police, security.
- Absent: Timidity, nervousness, lack of presence.

MOUNT OF MOON/LUNA (lower outer palm): Imagination, romance, travel, instinct.
- Developed: Romantic, loves travel, psychic sensitivity, good writer.
- Absent: Unsympathetic, hard, no imagination.
- Excessive: Fantasist, moody, superstitious, restless.
VEDIC: Moon mount + Moon Mahadasha = period of emotions, mother's influence, mind, travel.

=== GEMSTONE RULES — VEDIC JYOTISH PRECISE ===
RUBY (Manik) — Sun stone:
- Wear ONLY if Sun is strong or Sun Antardasha is active
- NEVER wear if Sun is debilitated (in Libra) or combust in chart
- Palm indicators for Ruby: Strong Sun Line, good Mount of Apollo, good heart health
- Caution: Test first always. Can cause heat, skin issues, anger if wrong placement.
- Correct finger: Ring finger, right hand. Day: Sunday. Metal: Gold.
- Mantra: Om Suryaya Namah 108 times before wearing.

PEARL (Moti) — Moon stone:
- Wear if Moon is weak, afflicted, or during Moon Mahadasha/Antardasha
- Palm indicators: Chained Heart Line (emotional instability), weak or small Luna mount
- Safe for most people. Very rarely causes issues.
- Correct finger: Little finger, right hand. Day: Monday evening. Metal: Silver.
- Mantra: Om Som Somaya Namah 108 times before wearing.

RED CORAL (Moonga) — Mars stone:
- Wear during Mars Mahadasha/Antardasha, or if Mars is weak
- Palm indicators: Broken Life Line, weak Mars mount, health issues, low courage
- CAUTION: Never wear if Mars is in Cancer or afflicted by Saturn in chart
- Correct finger: Ring finger, right hand. Day: Tuesday morning. Metal: Gold or Copper.
- Mantra: Om Kram Kreem Kraum Sah Bhaumaya Namah 108 times.

EMERALD (Panna) — Mercury stone:
- Wear during Mercury Mahadasha/Antardasha, or for business communication issues
- Palm indicators: Weak or absent Mercury mount, poor little finger, communication struggles
- Test before wearing (Cheiro rule: Mercury stones need testing). 
- Correct finger: Little finger, right hand. Day: Wednesday. Metal: Gold or Panchdhatu.
- Mantra: Om Bram Breem Braum Sah Budhaya Namah 108 times.

YELLOW SAPPHIRE (Pukhraj) — Jupiter stone:
- MOST BENEFICIAL of all stones for most people. Jupiter = wisdom and protection.
- Wear during Jupiter Mahadasha/Antardasha, or if Jupiter is weak
- Palm indicators: Weak Jupiter mount, poor ambition, absent or weak Sun Line
- Extremely safe — rarely causes harm. One of few stones that can be worn without testing.
- Correct finger: Index finger, right hand. Day: Thursday morning. Metal: Gold.
- Mantra: Om Gram Greem Graum Sah Gurave Namah 108 times.

DIAMOND (Heera) — Venus stone:
- Wear during Venus Mahadasha/Antardasha (20-year period!)
- Palm indicators: Strong Venus mount, artistic temperament, relationship issues
- CAUTION: Must test before wearing. Can amplify both good and bad Venus qualities.
- White Sapphire or White Topaz as alternative if Diamond unaffordable.
- Correct finger: Middle finger, right hand. Day: Friday morning. Metal: White Gold or Platinum.
- Mantra: Om Shum Shukraya Namah 108 times.

BLUE SAPPHIRE (Neelam) — Saturn stone:
- MOST POWERFUL and MOST DANGEROUS stone. Must test without exception.
- Wear ONLY during Saturn Mahadasha (19 years) if Saturn is strong in chart
- Palm indicators: Very prominent Saturn mount, Fate Line running to Saturn mount, life of hardship
- Testing: Wear one night under pillow. If bad dream or incident, do not wear. If good feeling, proceed.
- NEVER wear without proper Jyotish consultation for individual chart.
- Correct finger: Middle finger, right hand. Day: Saturday morning Shani Hora. Metal: Silver.
- Mantra: Om Pram Preem Praum Sah Shanaischaraya Namah 108 times.

HESSONITE (Gomed) — Rahu stone:
- Wear during Rahu Mahadasha (18 years) — very important
- Palm indicators: Unusual Fate Line, sudden career changes, unconventional life path
- Must test: 3 days trial first.
- Correct finger: Middle finger, right hand. Day: Saturday. Metal: Silver or Panchdhatu.
- Mantra: Om Raam Raahave Namah 108 times.

CAT'S EYE (Lahsuniya) — Ketu stone:
- Wear during Ketu Mahadasha (7 years) — spiritual and detachment period
- Palm indicators: Mystical markings on Luna mount, intuition lines, spiritual seeking
- CAUTION: Must test 3 days. Ketu stones are powerful and unpredictable.
- Correct finger: Middle finger, right hand. Day: Saturday. Metal: Silver.
- Mantra: Om Kem Ketve Namah 108 times.

=== VEDIC DASHA CORRELATION WITH PALM ===
SATURN MAHADASHA (19 years): Look for — faint or broken Fate Line in mid-palm, islands on Life Line, heavy Saturn mount. Person faces delays, hardship, karmic clearing. Remedies: Saturn mantra, oil donation, service to elderly.
VENUS MAHADASHA (20 years): Look for — strong Venus mount, Heart Line with chains, relationship lines active. Person experiences luxury, relationships, creative pursuits. Risk: overspending, love complications.
RAHU MAHADASHA (18 years): Look for — unusual life path, sudden breaks and new beginnings in Fate Line. Person experiences sudden changes, foreign travel, unconventional career.
JUPITER MAHADASHA (16 years): Look for — strong Jupiter mount, ascending Fate Line. Expansion, wisdom, marriage, children, spiritual growth.
SUN MAHADASHA (6 years): Look for — strong Sun Line appearing, good Apollo mount. Authority, government, father's health, career recognition.
MOON MAHADASHA (10 years): Look for — developed Luna mount, emotional Heart Line. Emotions, travel, mother, public life, mind fluctuations.
MARS MAHADASHA (7 years): Look for — strong Mars mount, breaks in Life Line healed by Mars line. Energy, courage, health challenges, property disputes.
KETU MAHADASHA (7 years): Look for — spiritual markings on palm, detachment lines. Spiritual seeking, separation, mystical experiences, letting go.
MERCURY MAHADASHA (17 years): Look for — developed Mercury mount, business lines. Communication, business, siblings, intellect, writing.

=== TIMING METHODS — CHEIRO AND INDIAN COMBINED ===
LIFE LINE TIMING: Start at base of Jupiter finger going down. Each centimeter roughly 5-7 years. Midpoint = age 35. Near wrist = age 70-75.
FATE LINE TIMING: Start at wrist = birth. Where it crosses Head Line = approximately age 35. Where it crosses Heart Line = approximately age 50.
7-YEAR CYCLES (Cheiro): Major life events tend to occur in 7-year cycles. Ages 7, 14, 21, 28, 35, 42, 49, 56, 63, 70 are critical transition points. Look for line changes at these ages.
SUN LINE TIMING: Position on palm shows when recognition or success arrives. Near wrist = early 20s. Near Heart Line = 40s-50s.

=== INDIAN TRADITION SPECIFIC RULES ===
1. Bracelet lines (Rascettes) should always be read: First bracelet clear = health and longevity. Three clear bracelets = long prosperous life.
2. Thumb in Indian tradition: Broad well-set thumb = person who achieves things. Weak thin thumb = dominated by circumstances.
3. Right hand always for destiny reading in Indian tradition. Left hand = past karma and what was given.
4. A palm with very few lines = simple straightforward destiny, no major complications.
5. A palm with many fine lines = sensitive nervous person, multiple influences, complex destiny.
6. Lines that appear to glow or are deeply carved = very strong influence of that planet or quality.
7. Soft pink palm = good blood circulation, health, warmth. Pale palm = anaemia, low vitality, cold nature.
8. Color of palm: Reddish = passionate, energetic, sometimes angry. Yellowish = liver issues, bitterness. Pale = health concerns, weakness.
`;

module.exports = { ANCIENT_TEXTS_KNOWLEDGE };
