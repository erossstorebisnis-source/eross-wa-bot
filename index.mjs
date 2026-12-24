import crypto from "node:crypto";
import http from "node:http";
import makeWASocket, {
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  initAuthCreds,
  proto,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import qrcodeTerminal from "qrcode-terminal";

const BASE_URL = (process.env.EROSS_URL || "https://eross.my.id").replace(/\/+$/, "");
const SECRET = (process.env.EROSS_AUTOMATION_SECRET || "").trim();
const WORKER_GROUP_ID = (process.env.WA_WORKER_GROUP_ID || "").trim();
const PORT = Number(process.env.PORT || 7860);

const MAX_MSGS_PER_HOUR = 25;
const MAX_MSGS_PER_DAY = 120;

if (!SECRET) {
  console.error("ERROR: Set EROSS_AUTOMATION_SECRET di Space Secrets terlebih dahulu!");
  process.exit(1);
}

const silentLogger = {
  level: "silent",
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  child() {
    return this;
  },
};

const GAME_LABELS = {
  mlbb: "Mobile Legends",
  genshin: "Genshin Impact",
  hsr: "Honkai: Star Rail",
  wuwa: "Wuthering Waves",
  "Joki MLBB": "Mobile Legends",
  "Joki GI": "Genshin Impact",
  "Joki HSR": "Honkai: Star Rail",
  "Joki WuWa": "Wuthering Waves",
};

let connected = false;
let latestQr = "";
let pollingStarted = false;
let sendQueue = Promise.resolve();
let lastSentAt = 0;

const sentStore = new Map();
const pendingBindMap = new Map();
const cmdCooldownMap = new Map();
const sentTimestamps = [];

function pruneSentTimestamps() {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  while (sentTimestamps.length > 0 && sentTimestamps[0] < dayAgo) {
    sentTimestamps.shift();
  }
}

function getRateCounts() {
  pruneSentTimestamps();
  const hourAgo = Date.now() - 60 * 60 * 1000;
  let sentThisHour = 0;
  for (const ts of sentTimestamps) {
    if (ts >= hourAgo) sentThisHour++;
  }
  return { sentThisHour, sentToday: sentTimestamps.length };
}

function canSendMessage() {
  const { sentThisHour, sentToday } = getRateCounts();
  return sentThisHour < MAX_MSGS_PER_HOUR && sentToday < MAX_MSGS_PER_DAY;
}

function randBetween(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function safeSecretEqual(provided) {
  const a = Buffer.from(String(provided || "").trim(), "utf8");
  const b = Buffer.from(SECRET, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function toWaJid(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("08")) d = "62" + d.slice(1);
  return d ? `${d}@s.whatsapp.net` : "";
}

function jidToDigits(jid) {
  return String(jid || "").split(":")[0].split("@")[0].replace(/\D/g, "");
}

function extractText(msg) {
  const m = msg?.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();
}

function extractQuotedText(msg) {
  const q = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!q) return "";
  return q.conversation || q.extendedTextMessage?.text || "";
}

function extractOrderCode(text) {
  const m = String(text || "").toUpperCase().match(/\bJOKI-[A-Z0-9-]+\b/);
  return m ? m[0] : "";
}

// Remote auth state stored encrypted in Supabase via eross.my.id/api/wa-bot-auth
async function useRemoteAuthState() {
  const authUrl = `${BASE_URL}/api/wa-bot-auth`;
  const headers = {
    "Content-Type": "application/json",
    "x-webhook-secret": SECRET,
  };

  async function readSingle(id) {
    const res = await fetch(`${authUrl}?id=${encodeURIComponent(id)}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data?.value) return null;
    return JSON.parse(data.value, BufferJSON.reviver);
  }

  async function readMany(ids) {
    if (!ids.length) return {};
    const out = {};
    for (let i = 0; i < ids.length; i += 40) {
      const chunk = ids.slice(i, i + 40);
      const res = await fetch(
        `${authUrl}?ids=${encodeURIComponent(chunk.join(","))}`,
        { headers, signal: AbortSignal.timeout(10_000) }
      );
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      if (data?.values && typeof data.values === "object") {
        for (const [k, raw] of Object.entries(data.values)) {
          if (typeof raw === "string") {
            out[k] = JSON.parse(raw, BufferJSON.reviver);
          }
        }
      }
    }
    return out;
  }

  async function writeBatch(upserts, deletes) {
    await fetch(authUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ upserts, deletes }),
      signal: AbortSignal.timeout(12_000),
    });
  }

  const creds = (await readSingle("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const prefixed = ids.map((id) => `${type}-${id}`);
          const rawMap = await readMany(prefixed);
          const result = {};
          for (const id of ids) {
            let value = rawMap[`${type}-${id}`] ?? null;
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            result[id] = value;
          }
          return result;
        },
        set: async (data) => {
          const upserts = {};
          const deletes = [];
          for (const category in data) {
            for (const id in data[category]) {
              const key = `${category}-${id}`;
              const value = data[category][id];
              if (value) {
                upserts[key] = JSON.stringify(value, BufferJSON.replacer);
              } else {
                deletes.push(key);
              }
            }
          }
          if (Object.keys(upserts).length > 0 || deletes.length > 0) {
            await writeBatch(upserts, deletes);
          }
        },
      },
    },
    saveCreds: async () => {
      await writeBatch(
        { creds: JSON.stringify(creds, BufferJSON.replacer) },
        []
      );
    },
    clearAll: async () => {
      await fetch(authUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ clearAll: true }),
        signal: AbortSignal.timeout(10_000),
      });
    },
  };
}

function formatTemplate2(order, mentionTags) {
  const game =
    GAME_LABELS[order.gameId] || GAME_LABELS[order.product] || order.product || "Joki Game";
  const server = order.accountServer || "Asia";
  const feeLine =
    typeof order.workerFee === "number" && order.workerFee > 0
      ? [`💰 *Fee Worker:* Rp ${Math.round(order.workerFee).toLocaleString("id-ID")}`]
      : [];
  const opener = pick([
    "✅ *ORDER JOKI SIAP DIKERJAKAN*",
    "🔥 *ORDER BARU SUDAH LUNAS*",
    "⚡ *ORDER JOKI MASUK — SIAP GAS*",
  ]);
  return [
    opener,
    "",
    `🎮 *Game:* ${game}`,
    `⚡ *Layanan:* ${order.title}`,
    `🌐 *Server:* ${server}`,
    ...feeLine,
    `🧾 *Kode:* ${order.code}`,
    "📌 *Status:* Sudah Dibayar — Siap Gas!",
    "",
    "Reply pesan ini dengan *!ambil* untuk klaim order ini 👇",
    mentionTags || "@all",
  ].join("\n");
}

function formatBuyerNotif(n) {
  if (n.kind === "BUYER_DONE") {
    const opener = pick([
      "🎉 *ORDER JOKI SELESAI!*",
      "✅ *PESANAN KAMU SUDAH BERES!*",
      "🏆 *JOKI EROSS SELESAI!*",
    ]);
    const closer = pick([
      `Terima kasih sudah percaya EROSS! Cek bukti selesai & kasih ulasan di: ${BASE_URL}/katalog`,
      `Order beres kak! Foto bukti & tombol ulasan bisa dicek di: ${BASE_URL}/katalog`,
      `Sudah tuntas ya kak, silakan cek hasil & beri ulasan di: ${BASE_URL}/katalog`,
    ]);
    return [
      opener,
      "",
      `🧾 *Kode:* ${n.code}`,
      `⚡ *Layanan:* ${n.product} — ${n.title}`,
      ...(n.workerName ? [`👷 *Worker:* ${n.workerName}`] : []),
      "",
      closer,
    ].join("\n");
  }

  const opener = pick([
    "✅ *PEMBAYARAN DITERIMA!*",
    "💚 *PAYMENT TERVERIFIKASI!*",
    "🧾 *ORDER KAMU SUDAH MASUK ANTREAN!*",
  ]);
  const closer = pick([
    `Pantau progres order kapan saja di: ${BASE_URL}/katalog`,
    `Cek status pengerjaan secara live di: ${BASE_URL}/katalog`,
    `Progres joki bisa dipantau langsung di: ${BASE_URL}/katalog`,
  ]);
  return [
    opener,
    "",
    `🧾 *Kode:* ${n.code}`,
    `⚡ *Layanan:* ${n.product} — ${n.title}`,
    "📌 *Status:* Sedang diproses oleh tim worker EROSS.",
    "",
    closer,
  ].join("\n");
}

// Serialized anti-ban sender: random 4-8s gap + proportional 2-4.5s "composing" typing animation + rate caps
function sendTracked(sock, jid, content, isRateLimited = true) {
  const job = async () => {
    if (isRateLimited && !canSendMessage()) {
      console.warn("⚠️ Rate cap tercapai (25/jam atau 120/hari), pesan ditunda.");
      return null;
    }

    const minGap = randBetween(4000, 8000);
    const elapsed = Date.now() - lastSentAt;
    if (lastSentAt > 0 && elapsed < minGap) {
      await sleep(minGap - elapsed);
    }

    const textLen = typeof content?.text === "string" ? content.text.length : 40;
    const typingMs = Math.min(4500, Math.max(2000, Math.round(textLen * 22) + randBetween(0, 700)));

    try {
      await sock.sendPresenceUpdate("composing", jid);
    } catch {}
    await sleep(typingMs);
    try {
      await sock.sendPresenceUpdate("paused", jid);
    } catch {}

    const sent = await sock.sendMessage(jid, content);
    lastSentAt = Date.now();
    sentTimestamps.push(lastSentAt);
    pruneSentTimestamps();

    if (sent?.key?.id && sent?.message) {
      sentStore.set(sent.key.id, sent.message);
      if (sentStore.size > 80) sentStore.delete(sentStore.keys().next().value);
    }
    return sent;
  };
  const next = sendQueue.then(job, job);
  sendQueue = next.catch(() => {});
  return next;
}

async function callWorkerWa(payload) {
  const res = await fetch(`${BASE_URL}/api/worker-wa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-secret": SECRET },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12_000),
  });
  return { ok: res.ok, data: await res.json().catch(() => ({})) };
}

async function sendOrderDetailsPm(sock, workerJid, workerName, order) {
  const game =
    GAME_LABELS[order.gameId] || GAME_LABELS[order.product] || order.product || "Joki Game";
  await sendTracked(sock, workerJid, {
    text: [
      `✅ *Order ${order.code} berhasil kamu ambil, ${workerName}!*`,
      "",
      `🎮 *Game:* ${game}`,
      `⚡ *Layanan:* ${order.title}`,
      `💰 *Estimasi Fee:* Rp ${Math.round(order.workerFee || 0).toLocaleString("id-ID")}`,
      "",
      "🔐 *Detail Login Akun:*",
      `🌐 *Server:* ${order.accountServer || "Asia"}`,
      `📧 *Email/Login:* ${order.accountLogin || "-"}`,
      `🔑 *Password:* ${order.accountPassword || "-"}`,
      "",
      `Setelah selesai, kirim *foto bukti selesai* di chat ini dengan caption *!selesai* (atau lewat menu Worker di ${BASE_URL}/katalog).`,
    ].join("\n"),
  });
}

async function handleIncomingMessage(sock, msg) {
  if (!msg?.message || msg.key?.fromMe) return;
  const remoteJid = msg.key.remoteJid || "";
  const text = extractText(msg);
  if (!text) return;

  // Strictly only accept !ambil in the official worker group
  if (WORKER_GROUP_ID && remoteJid === WORKER_GROUP_ID) {
    if (!/^!ambil\b/i.test(text)) return;
    const senderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid || "";
    const waNumber = jidToDigits(senderJid);
    if (!waNumber) return;

    const now = Date.now();
    const prevCmd = cmdCooldownMap.get(waNumber) || 0;
    if (now - prevCmd < 5000) return;
    cmdCooldownMap.set(waNumber, now);

    const code = extractOrderCode(text) || extractOrderCode(extractQuotedText(msg));
    if (!code) {
      await sendTracked(sock, remoteJid, {
        text: "⚠️ Reply pesan order yang ingin diambil sambil ketik *!ambil* ya.",
      });
      return;
    }

    const claimRes = await callWorkerWa({ action: "claim", waNumber, code });
    if (claimRes.data?.needBind) {
      pendingBindMap.set(waNumber, { code, mentionJid: senderJid });
      await sendTracked(sock, remoteJid, {
        text: `👋 @${waNumber}, WA kamu belum tertaut ke Daftar Worker. Cek PM dari bot untuk kirim *email worker* kamu ya!`,
        mentions: [senderJid],
      });
      await sendTracked(sock, senderJid, {
        text: `Halo! Untuk mengambil order *${code}*, balas pesan ini dengan *email worker* yang terdaftar di website EROSS (contoh: andi@gmail.com).`,
      });
      return;
    }

    if (claimRes.data?.alreadyClaimed) {
      await sendTracked(sock, remoteJid, {
        text: `⚠️ Order *${code}* sudah diambil oleh *${claimRes.data.claimedBy}*.`,
      });
      return;
    }

    if (!claimRes.data?.ok) {
      await sendTracked(sock, remoteJid, {
        text: `⚠️ ${claimRes.data?.error || "Gagal mengambil order."}`,
      });
      return;
    }

    const ord = claimRes.data.order;
    const workerName = claimRes.data.worker?.name || "Worker";
    await sendTracked(sock, remoteJid, {
      text: `✅ Order *${ord.code}* diambil oleh *${workerName}* (@${waNumber})! Detail akun sudah dikirim ke PM.`,
      mentions: [senderJid],
    });
    await sendOrderDetailsPm(sock, senderJid, workerName, ord);
    return;
  }

  // Strictly ignore non-group unknown DMs unless !selesai, !daftar, or pending bind reply
  if (!remoteJid.endsWith("@s.whatsapp.net")) return;
  const waNumber = jidToDigits(remoteJid);
  if (!waNumber) return;

  const imgMsg = msg.message?.imageMessage;
  if (imgMsg && /^!selesai\b/i.test(text)) {
    const buf = await downloadMediaMessage(msg, "buffer", {});
    if (buf.length > 2 * 1024 * 1024) {
      await sendTracked(sock, remoteJid, {
        text: "⚠️ Ukuran foto terlalu besar (maksimal 2 MB). Kirim ulang versi lebih kecil ya.",
      });
      return;
    }
    const mime = imgMsg.mimetype || "image/jpeg";
    const completionProofUrl = `data:${mime};base64,${buf.toString("base64")}`;
    const code = extractOrderCode(text);
    const doneRes = await callWorkerWa({
      action: "complete",
      waNumber,
      code,
      completionProofUrl,
    });

    if (doneRes.data?.needBind) {
      await sendTracked(sock, remoteJid, {
        text: "⚠️ WA kamu belum tertaut ke Daftar Worker. Kirim *email worker* kamu dulu di chat ini.",
      });
      return;
    }
    if (!doneRes.data?.ok) {
      await sendTracked(sock, remoteJid, {
        text: `⚠️ ${doneRes.data?.error || "Gagal menyelesaikan order."}`,
      });
      return;
    }

    const fee = Math.round(doneRes.data.workerShare || 0).toLocaleString("id-ID");
    const bal = Math.round(doneRes.data.newBalance || 0).toLocaleString("id-ID");
    await sendTracked(sock, remoteJid, {
      text: [
        `🎉 *Order ${doneRes.data.code} SELESAI!*`,
        `⚡ *Layanan:* ${doneRes.data.title}`,
        `💰 *Komisi masuk:* +Rp ${fee}`,
        `💳 *Total saldo worker:* Rp ${bal}`,
        "",
        "Pembeli otomatis menerima notifikasi selesai & foto bukti kamu.",
      ].join("\n"),
    });
    return;
  }

  const pending = pendingBindMap.get(waNumber);
  const isExplicitCmd = /^!daftar\s+/i.test(text);
  const isPendingReply = Boolean(pending) && text.length <= 80;
  if (!isExplicitCmd && !isPendingReply) return;

  const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (!emailMatch) {
    await sendTracked(sock, remoteJid, {
      text: "⚠️ Format email belum valid. Kirim email worker kamu yang terdaftar di website (contoh: andi@gmail.com).",
    });
    return;
  }

  const email = emailMatch[0].toLowerCase();
  const bindRes = await callWorkerWa({ action: "bind", waNumber, email });
  if (!bindRes.data?.ok) {
    pendingBindMap.delete(waNumber);
    await sendTracked(sock, remoteJid, {
      text: `❌ Gagal menautkan email: ${bindRes.data?.error || "Email tidak ditemukan"}`,
    });
    return;
  }

  const workerName = bindRes.data.worker?.name || email;
  await sendTracked(sock, remoteJid, {
    text: `✅ Berhasil! Nomor WA kamu sekarang tertaut ke akun worker *${workerName}* (${email}).`,
  });

  if (pending?.code && WORKER_GROUP_ID) {
    pendingBindMap.delete(waNumber);
    const claimRes = await callWorkerWa({ action: "claim", waNumber, code: pending.code });
    if (claimRes.data?.ok) {
      const ord = claimRes.data.order;
      await sendTracked(sock, WORKER_GROUP_ID, {
        text: `✅ Order *${ord.code}* diambil oleh *${workerName}* (@${waNumber})! Detail akun sudah dikirim ke PM.`,
        mentions: [pending.mentionJid || remoteJid],
      });
      await sendOrderDetailsPm(sock, remoteJid, workerName, ord);
    } else if (claimRes.data?.alreadyClaimed) {
      await sendTracked(sock, remoteJid, {
        text: `⚠️ Order *${pending.code}* keburu diambil oleh *${claimRes.data.claimedBy}*.`,
      });
    }
  }
}

async function pollLoop(sock) {
  while (true) {
    try {
      if (connected && canSendMessage()) {
        const res = await fetch(`${BASE_URL}/api/worker-notif-queue`, {
          headers: { "x-webhook-secret": SECRET },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const { orders = [], buyerNotifs = [] } = await res.json();
          for (const order of orders) {
            if (!WORKER_GROUP_ID || !canSendMessage()) continue;
            let mentions = [];
            try {
              const meta = await sock.groupMetadata(WORKER_GROUP_ID);
              const botNum = (sock.user?.id || "").split(":")[0].split("@")[0];
              mentions = (meta.participants || [])
                .map((p) => p.id)
                .filter((id) => id && id.split("@")[0] !== botNum);
            } catch {}
            const mentionTags = mentions.map((id) => `@${id.split("@")[0]}`).join(" ");
            const sent = await sendTracked(sock, WORKER_GROUP_ID, {
              text: formatTemplate2(order, mentionTags),
              mentions,
            });
            if (sent) {
              await fetch(`${BASE_URL}/api/worker-notif-queue`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-webhook-secret": SECRET },
                body: JSON.stringify({ code: order.code, kind: "GROUP" }),
              });
              console.log(`📤 Terkirim ke Grup Worker: ${order.code}`);
            }
          }

          for (const n of buyerNotifs) {
            if (!canSendMessage()) break;
            const jid = toWaJid(n.buyerWa);
            if (!jid) continue;
            try {
              // Verify buyer number actually exists on WhatsApp before sending
              const check = await sock.onWhatsApp(jid);
              const valid = Array.isArray(check) && check.length > 0 && check[0]?.exists;
              if (!valid) {
                await fetch(`${BASE_URL}/api/worker-notif-queue`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "x-webhook-secret": SECRET },
                  body: JSON.stringify({ code: n.code, kind: n.kind }),
                });
                continue;
              }
              const targetJid = check[0].jid || jid;
              const sent = await sendTracked(sock, targetJid, { text: formatBuyerNotif(n) });
              if (sent) {
                await fetch(`${BASE_URL}/api/worker-notif-queue`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "x-webhook-secret": SECRET },
                  body: JSON.stringify({ code: n.code, kind: n.kind }),
                });
                console.log(`📩 Notif WA pembeli (${n.kind}): ${n.code}`);
              }
            } catch {}
          }
        }
      }
    } catch {}
    await sleep(12_000);
  }
}

async function startBot() {
  const { state, saveCreds, clearAll } = await useRemoteAuthState();
  const { version } = await fetchLatestWaWebVersion();
  console.log("🚀 Connecting EROSS WA Bot v" + version.join("."));

  const sock = makeWASocket({
    version,
    auth: state,
    logger: silentLogger,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    getMessage: async (key) => sentStore.get(key.id),
  });

  sock.ev.on("creds.update", () => {
    saveCreds().catch((e) => console.error("saveCreds err:", e.message));
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages || []) {
      try {
        await handleIncomingMessage(sock, msg);
      } catch {}
    }
  });

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      latestQr = qr;
      connected = false;
      console.log("\n📱 QR tersedia di /qr?secret=... (Private Space)");
      qrcodeTerminal.generate(qr, { small: true });
    }
    if (connection === "open") {
      connected = true;
      latestQr = "";
      console.log("✅ EROSS WA Bot 24/7 terhubung & aktif!");
      if (!pollingStarted) {
        pollingStarted = true;
        pollLoop(sock);
      }
    }
    if (connection === "close") {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(() => startBot().catch(() => {}), 5000);
      } else {
        console.log("❌ Logged out dari WA. Membersihkan sesi remote untuk scan ulang...");
        await clearAll().catch(() => {});
        setTimeout(() => startBot().catch(() => {}), 5000);
      }
    }
  });
}

// Lightweight HTTP server for HF Spaces health check & protected 1-time QR scan
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  if (url.pathname === "/health" || url.pathname === "/") {
    const { sentThisHour, sentToday } = getRateCounts();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        connected,
        uptimeSec: Math.round(process.uptime()),
        sentThisHour,
        sentToday,
      })
    );
    return;
  }

  if (url.pathname === "/qr") {
    const provided = url.searchParams.get("secret") || "";
    if (!safeSecretEqual(provided)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Unauthorized");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (connected) {
      res.end(
        "<!doctype html><body style='font-family:sans-serif;text-align:center;padding:40px;background:#0b1120;color:#10b981'><h2>✅ WA sudah terhubung &amp; aktif 24/7!</h2></body>"
      );
      return;
    }
    if (!latestQr) {
      res.end(
        "<!doctype html><meta http-equiv='refresh' content='3'><body style='font-family:sans-serif;text-align:center;padding:40px;background:#0b1120;color:#e2e8f0'><h2>Menunggu QR dari WhatsApp...</h2><p>Halaman auto-refresh tiap 3 detik.</p></body>"
      );
      return;
    }
    const imgUrl = await QRCode.toDataURL(latestQr, { width: 320, margin: 2 });
    res.end(
      `<!doctype html><meta http-equiv='refresh' content='20'><body style='font-family:sans-serif;text-align:center;padding:40px;background:#0b1120;color:#e2e8f0'><h2>Scan QR WhatsApp (1× Saja)</h2><img src='${imgUrl}' style='border-radius:16px;background:#fff;padding:12px'/><p>Buka WhatsApp → Perangkat Tertaut → Tautkan Perangkat</p></body>`
    );
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`🌐 HTTP health server listening on :${PORT}`);
});

startBot().catch((err) => {
  console.error("Fatal startBot error:", err);
  process.exit(1);
});
