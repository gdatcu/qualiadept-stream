# Qualiadept External Discord Monitor (Cloudflare Workers Free)

Monitor extern **0 lei/lună (fără card bancar)**: rulează din rețeaua Cloudflare la fiecare **5 minute** și verifică din exterior:
1. `https://media.qualiadept.eu/afostodata/manifest.json` (HTTP 200, JSON valid, minim `5000` fișiere)
2. Un fișier real `/afostodata/by-id/<id>.<ext>` cu `Range: bytes=0-15` (confirmă că decriptarea `rclone crypt` + Caddy funcționează)
3. `https://media.qualiadept.eu/health` (Jellyfin Healthy)
4. Opțional: URL-ul site-ului `a-fost-odata` (`FRONTEND_URL`)

## Instalare rapidă (din contul tău Cloudflare gratuit, fără card)

1. Creează un Webhook în canalul tău de **Discord**:
   - *Server Settings / Channel Settings → Integrations → Webhooks → New Webhook → Copy Webhook URL*
2. În Cloudflare Dashboard → **Workers & Pages → KV → Create a namespace** numit `STATE_KV` *(recomandat ca să nu primești spam; îți trimite mesaj doar când pică/revine ceva + rezumat zilnic la 07:00 UTC)*.
   - Copiază `id`-ul namespace-ului în `wrangler.toml` (decomentează blocul `[[kv_namespaces]]`).
3. De pe laptop (sau direct din terminal):
   ```bash
   cd cloudflare-monitor
   npx wrangler login
   npx wrangler secret put DISCORD_WEBHOOK_URL
   npx wrangler deploy
   ```
4. Testează instant în browser sau `curl`:
   - `https://qualiadept-discord-monitor.<subdomeniul-tau>.workers.dev/test?notify=1`
   - Ar trebui să primești imediat mesajul albastru de test în Discord!
