# TOMATO SMP — Minecraft AFK Bot

Node.js (`mineflayer`) Minecraft Java AFK bot with:
- Real **Server Status** monitoring (`ONLINE` / `OFFLINE` / `UNKNOWN` via DNS SRV + Minecraft Server List Ping every 15s)
- Real **Bot Status** tracking (`CONNECTED` / `CONNECTING` / `DISCONNECTED` via Mineflayer `spawn`)
- Randomized Anti-AFK actions (look, jump, sneak, arm swing, micro-step)
- Auto-reconnect with exponential backoff + auto-respawn
- Mobile-friendly dark web dashboard (`http://localhost:3000`) + `/health` keep-alive endpoint

---

## Important Note (Aternos)
1. **Server pehle Aternos panel se ON karna padega** — koi bhi Minecraft bot offline Aternos server ko khud start nahi kar sakta; server online hone ke baad bot automatically join karke active rakhega.
2. **Aternos ToS Warning:** Aternos officially AFK bots ko allow nahi karta aur detect hone par server suspend ho sakta hai. Apne risk par use karein.
3. **Cracked / Offline Mode:** Default `config.json` offline/cracked mode (`"auth": "offline"`) ke liye set hai (Aternos Options → **Cracked: ON** hona chahiye).

---

## Option 1: Android Termux par chalana (Recommended for Phone)
1. Zip extract karein aur folder me jaayein:
   ```bash
   unzip TomatoSMP-AFK-Bot.zip
   cd TomatoSMP-AFK-Bot
   ```
2. Launcher chalayein:
   ```bash
   chmod +x start-termux.sh
   ./start-termux.sh
   ```
3. Phone ke browser me dashboard kholein: `http://localhost:3000`

---

## Option 2: Replit / Render / VPS par 24/7 chalana
1. Project upload karein (GitHub ya direct zip).
2. Install command: `npm install`
3. Start command: `npm start`
4. Free web host (Render / Replit) ko sleep hone se rokne ke liye **UptimeRobot** par apne app ka `/health` URL every 5 minutes ping karwayein.

---

## Configuration (`config.json`)
`config.json` ya web dashboard se kabhi bhi server change kar sakte hain:
- `host`: Aternos server address (default: `TomatoSMP.aternos.me`)
- `port`: Server port (default: `35074`)
- `username`: Bot ka in-game naam (default: `TomatoAFK`)
- `version`: `false` rakhein (auto-detect, Minecraft 1.8 – 1.21.11 supported)
- `loginCommand`: Agar server me AuthMe plugin hai to `"/login yourpassword"` daal sakte hain
