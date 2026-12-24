---
title: EROSS WA Bot
emoji: 🤖
colorFrom: green
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---

# EROSS WA Bot (Private Hugging Face Space — 24/7 Gratis)

Bot WhatsApp EROSS dengan sesi login terenkripsi di Supabase (lewat `eross.my.id/api/wa-bot-auth`), **animasi mengetik natural**, **anti-limit spam**, dan **filter anti-scam**.

## Cara Deploy (2 Menit, Tanpa Kartu)

1. Buka [huggingface.co/new-space](https://huggingface.co/new-space)
   - **Space name:** `eross-wa-bot`
   - **SDK:** `Docker` → `Blank`
   - **Visibility:** wajib pilih **`Private`** (biar aman & tidak ada yang bisa lihat log/QR)
2. Upload 4 file dari folder `scripts/hf-wa-bot/`:
   - `package.json`
   - `Dockerfile`
   - `README.md`
   - `index.mjs`
3. Buka **Settings → Variables and secrets → New secret**, tambahkan 3 secret:
   - `EROSS_URL` = `https://eross.my.id`
   - `EROSS_AUTOMATION_SECRET` = *(samakan dengan env Vercel `EROSS_AUTOMATION_SECRET`)*
   - `WA_WORKER_GROUP_ID` = *(ID grup worker WA, misal `120363...@g.us`)*
4. Tunggu status **Running**, lalu buka URL Space kamu + `/qr?secret=<EROSS_AUTOMATION_SECRET>` untuk **scan QR 1 kali saja**.
   - Begitu tersambung, halaman `/qr` otomatis terkunci dan sesi login tersimpan terenkripsi di Supabase (tidak hilang walau Space restart).
5. *(Opsional anti-sleep 48 jam)*: Set env `WA_BOT_HEALTH_URL` = `https://<space-url>/health` (dan `HF_TOKEN` untuk Private Space) di Vercel agar di-ping otomatis tiap hari oleh Cron `/api/cron/wa-keepalive`.
