const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const express = require('express');
const mineflayer = require('mineflayer');
const mc = require('minecraft-protocol');

const CONFIG_PATH = path.join(__dirname, 'config.json');

function parseUsernames(rawList, fallback) {
  if (typeof rawList === 'string' && rawList.trim()) {
    const names = rawList
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (names.length > 0) return [...new Set(names)].slice(0, 10);
  }
  if (Array.isArray(rawList) && rawList.length > 0) {
    const names = rawList.map(s => String(s).trim()).filter(Boolean);
    if (names.length > 0) return [...new Set(names)].slice(0, 10);
  }
  return fallback;
}

function loadConfig() {
  const fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const defaultNames = ['TomatoAFK'];
  return {
    ...fileCfg,
    host: process.env.MC_HOST || fileCfg.host,
    port: process.env.MC_PORT ? Number(process.env.MC_PORT) : Number(fileCfg.port || 25565),
    usernames: parseUsernames(process.env.MC_USERNAMES || fileCfg.usernames, defaultNames),
    auth: process.env.MC_AUTH || fileCfg.auth || 'offline',
    version: process.env.MC_VERSION ? process.env.MC_VERSION : (fileCfg.version || false),
    autoJoin: process.env.AUTO_JOIN !== undefined ? process.env.AUTO_JOIN === 'true' : Boolean(fileCfg.autoJoin),
    authPassword: process.env.AUTH_PASSWORD !== undefined ? process.env.AUTH_PASSWORD : (fileCfg.authPassword || ''),
    rejoinAfterRegister: process.env.REJOIN_AFTER_REGISTER !== undefined
      ? process.env.REJOIN_AFTER_REGISTER === 'true'
      : (fileCfg.rejoinAfterRegister !== undefined ? Boolean(fileCfg.rejoinAfterRegister) : true),
    joinDelayMs: process.env.JOIN_DELAY_MS ? Number(process.env.JOIN_DELAY_MS) : Number(fileCfg.joinDelayMs || 6000)
  };
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  } catch (err) {
    addLog('WARN', `Could not write config.json: ${err.message}`);
  }
}

let config = loadConfig();

const MAX_LOGS = 160;
const logs = [];

function addLog(level, message) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message
  };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  console.log(`[${entry.time.slice(11, 19)}] [${level}] ${message}`);
}

const serverState = {
  status: 'UNKNOWN', // ONLINE | OFFLINE | UNKNOWN
  host: config.host,
  port: config.port,
  playersOnline: null,
  playersMax: null,
  version: null,
  latencyMs: null,
  motd: '',
  lastCheckAt: null,
  lastSuccessfulCheckAt: null,
  lastError: null
};

let autoJoin = Boolean(config.autoJoin);
let pingTimer = null;
let pingInFlight = false;
let staggeredTimers = [];

const botSlots = new Map();

function createSlot(username) {
  return {
    username,
    status: 'DISCONNECTED', // CONNECTED | CONNECTING | DISCONNECTED
    authStatus: 'IDLE', // IDLE | REGISTERING | LOGGING_IN | AUTHENTICATED
    connectedAt: null,
    position: null,
    health: null,
    food: null,
    lastDisconnectReason: null,
    reconnectAttempts: 0,
    nextReconnectAt: null,
    manualStop: !autoJoin,
    instance: null,
    antiAfkTimer: null,
    reconnectTimer: null,
    authFallbackTimer: null
  };
}

function syncSlotsWithConfig() {
  const desired = new Set(config.usernames);
  for (const [name] of botSlots.entries()) {
    if (!desired.has(name)) {
      disconnectBot(name, 'Removed from roster');
      botSlots.delete(name);
    }
  }
  for (const name of config.usernames) {
    if (!botSlots.has(name)) {
      botSlots.set(name, createSlot(name));
    }
  }
}

function clearStaggeredTimers() {
  for (const t of staggeredTimers) clearTimeout(t);
  staggeredTimers = [];
}

function extractMotd(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return desc.replace(/§[0-9a-fk-or]/gi, '').trim();
  let text = typeof desc.text === 'string' ? desc.text : '';
  if (Array.isArray(desc.extra)) {
    for (const part of desc.extra) text += extractMotd(part);
  }
  return text.replace(/§[0-9a-fk-or]/gi, '').trim();
}

function isAternosOfflineMotd(motd, versionName) {
  const m = (motd || '').toLowerCase();
  const v = (versionName || '').toLowerCase();
  return (
    m.includes('server is offline') ||
    m.includes('this server is offline') ||
    m.includes('server not found') ||
    v.includes('offline')
  );
}

async function resolveTarget(host, port) {
  const numericPort = Number(port);
  if (numericPort && numericPort !== 25565) {
    return { host, port: numericPort };
  }
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    if (records && records.length > 0) {
      return { host: records[0].name, port: records[0].port };
    }
  } catch {
    // Fall back to direct host + port
  }
  return { host, port: numericPort || 25565 };
}

async function checkServerStatus() {
  if (pingInFlight) return;
  pingInFlight = true;
  serverState.host = config.host;
  serverState.port = Number(config.port) || 25565;

  const start = Date.now();
  try {
    const target = await resolveTarget(config.host, config.port);
    const res = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Ping timeout (8s)')), 8000);
      mc.ping({ host: target.host, port: target.port }, (err, result) => {
        clearTimeout(timeout);
        if (err) return reject(err);
        resolve(result);
      });
    });

    const nowIso = new Date().toISOString();
    const motd = extractMotd(res.description);
    const versionName = res.version?.name || null;
    const offlineBanner = isAternosOfflineMotd(motd, versionName);

    serverState.lastCheckAt = nowIso;
    serverState.lastSuccessfulCheckAt = nowIso;
    serverState.latencyMs = typeof res.latency === 'number' ? res.latency : Date.now() - start;
    serverState.motd = motd;
    serverState.version = versionName;
    serverState.playersOnline = res.players?.online ?? null;
    serverState.playersMax = res.players?.max ?? null;
    serverState.lastError = null;

    const prevStatus = serverState.status;
    serverState.status = offlineBanner ? 'OFFLINE' : 'ONLINE';

    if (prevStatus !== serverState.status) {
      addLog('INFO', `Server status changed: ${prevStatus} -> ${serverState.status} (${motd || 'no MOTD'})`);
    }

    if (serverState.status === 'ONLINE' && autoJoin) {
      connectIdleBotsStaggered();
    }
  } catch (err) {
    const prevStatus = serverState.status;
    serverState.lastCheckAt = new Date().toISOString();
    serverState.lastError = err.message || 'Ping failed';
    serverState.status = prevStatus === 'UNKNOWN' ? 'UNKNOWN' : 'OFFLINE';
    if (prevStatus !== serverState.status) {
      addLog('WARN', `Server ping failed (${serverState.lastError}); status -> ${serverState.status}`);
    }
  } finally {
    pingInFlight = false;
  }
}

function clearSlotTimers(slot) {
  if (slot.antiAfkTimer) {
    clearTimeout(slot.antiAfkTimer);
    slot.antiAfkTimer = null;
  }
  if (slot.reconnectTimer) {
    clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = null;
  }
  if (slot.authFallbackTimer) {
    clearTimeout(slot.authFallbackTimer);
    slot.authFallbackTimer = null;
  }
  slot.nextReconnectAt = null;
}

function scheduleAntiAfk(slot, bot) {
  if (slot.antiAfkTimer) clearTimeout(slot.antiAfkTimer);
  const baseMs = Math.max(10000, Number(config.antiAfkIntervalMs) || 25000);
  const jitter = Math.floor((Math.random() - 0.5) * 10000);
  const delay = Math.max(7000, baseMs + jitter);

  slot.antiAfkTimer = setTimeout(() => {
    if (!bot || bot !== slot.instance || slot.status !== 'CONNECTED') return;

    try {
      const action = Math.floor(Math.random() * 4);
      if (action === 0) {
        const yaw = Math.random() * Math.PI * 2;
        const pitch = (Math.random() - 0.5) * 0.6;
        bot.look(yaw, pitch, false).catch(() => {});
      } else if (action === 1) {
        bot.setControlState('jump', true);
        setTimeout(() => {
          if (bot === slot.instance) bot.setControlState('jump', false);
        }, 320);
      } else if (action === 2) {
        bot.setControlState('sneak', true);
        bot.swingArm('right');
        setTimeout(() => {
          if (bot === slot.instance) bot.setControlState('sneak', false);
        }, 650);
      } else {
        bot.setControlState('forward', true);
        setTimeout(() => {
          if (bot !== slot.instance) return;
          bot.setControlState('forward', false);
          bot.setControlState('back', true);
          setTimeout(() => {
            if (bot === slot.instance) bot.setControlState('back', false);
          }, 280);
        }, 280);
      }

      if (bot.entity?.position) {
        const p = bot.entity.position;
        slot.position = {
          x: Number(p.x.toFixed(1)),
          y: Number(p.y.toFixed(1)),
          z: Number(p.z.toFixed(1))
        };
      }
      slot.health = typeof bot.health === 'number' ? Math.round(bot.health) : slot.health;
      slot.food = typeof bot.food === 'number' ? Math.round(bot.food) : slot.food;
    } catch (err) {
      addLog('WARN', `[${slot.username}] Anti-AFK error: ${err.message}`);
    }

    scheduleAntiAfk(slot, bot);
  }, delay);
}

function scheduleReconnect(slot, reason, customDelayMs = null) {
  if (slot.reconnectTimer) {
    clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = null;
  }
  if (slot.manualStop || !autoJoin) return;

  let roundedMs;
  if (customDelayMs !== null) {
    roundedMs = customDelayMs;
  } else {
    slot.reconnectAttempts += 1;
    const base = Math.max(6000, Number(config.reconnectDelayMs) || 15000);
    const maxDelay = Math.max(base, Number(config.maxReconnectDelayMs) || 60000);
    const extraJitter = Math.floor(Math.random() * 4000);
    roundedMs = Math.round(Math.min(maxDelay, base * Math.pow(1.5, Math.min(slot.reconnectAttempts - 1, 5))) + extraJitter);
  }

  slot.nextReconnectAt = new Date(Date.now() + roundedMs).toISOString();
  addLog('INFO', `[${slot.username}] Reconnecting in ${(roundedMs / 1000).toFixed(0)}s (${reason})`);

  slot.reconnectTimer = setTimeout(() => {
    slot.reconnectTimer = null;
    slot.nextReconnectAt = null;
    if (!slot.manualStop && autoJoin) {
      connectBot(slot.username);
    }
  }, roundedMs);
}

function cleanupSlotBot(slot, bot) {
  if (slot.antiAfkTimer) {
    clearTimeout(slot.antiAfkTimer);
    slot.antiAfkTimer = null;
  }
  if (slot.authFallbackTimer) {
    clearTimeout(slot.authFallbackTimer);
    slot.authFallbackTimer = null;
  }
  if (bot) {
    try {
      bot.removeAllListeners();
    } catch {
      // ignore
    }
  }
  if (bot === slot.instance) {
    slot.instance = null;
  }
  slot.status = 'DISCONNECTED';
  slot.authStatus = 'IDLE';
  slot.connectedAt = null;
  slot.position = null;
}

function connectBot(username) {
  const slot = botSlots.get(username);
  if (!slot) return;
  if (slot.instance || slot.status === 'CONNECTING' || slot.status === 'CONNECTED') return;

  if (slot.reconnectTimer) {
    clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = null;
    slot.nextReconnectAt = null;
  }
  slot.manualStop = false;
  slot.status = 'CONNECTING';
  slot.authStatus = 'IDLE';
  addLog('INFO', `[${username}] Connecting to ${config.host}:${config.port}...`);

  const options = {
    host: config.host,
    port: Number(config.port) || 25565,
    username,
    auth: config.auth || 'offline',
    version: config.version || false,
    hideErrors: false
  };

  let bot;
  try {
    bot = mineflayer.createBot(options);
  } catch (err) {
    slot.status = 'DISCONNECTED';
    slot.lastDisconnectReason = err.message;
    addLog('ERROR', `[${username}] Create failed: ${err.message}`);
    scheduleReconnect(slot, err.message);
    return;
  }

  slot.instance = bot;

  let sentRegister = false;
  let sentLogin = false;
  let pendingRejoinAfterReg = false;

  function triggerRegister() {
    const pass = (config.authPassword || '').trim();
    if (!pass || sentRegister || bot !== slot.instance) return;
    sentRegister = true;
    slot.authStatus = 'REGISTERING';
    setTimeout(() => {
      if (bot !== slot.instance) return;
      bot.chat(`/register ${pass} ${pass}`);
      addLog('INFO', `[${username}] Sent /register <password> <confirmPassword>.`);
    }, 1500);
  }

  function triggerLogin() {
    const pass = (config.authPassword || '').trim();
    if (!pass || sentLogin || bot !== slot.instance) return;
    sentLogin = true;
    slot.authStatus = 'LOGGING_IN';
    setTimeout(() => {
      if (bot !== slot.instance) return;
      bot.chat(`/login ${pass}`);
      addLog('INFO', `[${username}] Sent /login <password>.`);
    }, 1500);
  }

  bot.once('login', () => {
    if (bot !== slot.instance) return;
    addLog('INFO', `[${username}] Logged in (protocol ${bot.version}).`);
  });

  bot.on('messagestr', (rawMsg) => {
    if (bot !== slot.instance) return;
    const msg = (rawMsg || '').trim();
    const lower = msg.toLowerCase();
    if (!msg) return;

    const hasPass = Boolean((config.authPassword || '').trim());
    if (!hasPass) return;

    // 1. AuthMe asks to register
    if (
      lower.includes('/register') ||
      lower.includes('please register') ||
      lower.includes('not registered') ||
      lower.includes('register to the server')
    ) {
      triggerRegister();
      return;
    }

    // 2. AuthMe asks to login
    if (
      lower.includes('/login') ||
      lower.includes('please login') ||
      lower.includes('please, login') ||
      lower.includes('already registered')
    ) {
      triggerLogin();
      return;
    }

    // 3. Registration succeeded -> quit and rejoin to /login cleanly
    if (
      sentRegister &&
      !pendingRejoinAfterReg &&
      (lower.includes('successfully registered') ||
        lower.includes('registered!') ||
        lower.includes('registration successful'))
    ) {
      addLog('INFO', `[${username}] AuthMe registration succeeded!`);
      if (config.rejoinAfterRegister) {
        pendingRejoinAfterReg = true;
        addLog('INFO', `[${username}] Quitting in 3s to rejoin and /login...`);
        setTimeout(() => {
          if (bot !== slot.instance) return;
          try {
            bot.quit('Rejoining to login after register');
          } catch {
            try { bot.end(); } catch {}
          }
        }, 3000);
      } else {
        slot.authStatus = 'AUTHENTICATED';
        scheduleAntiAfk(slot, bot);
      }
      return;
    }

    // 4. Login succeeded -> start Anti-AFK
    if (
      lower.includes('successful login') ||
      lower.includes('successfully logged in') ||
      lower.includes('logged in!') ||
      lower.includes('welcome back')
    ) {
      if (slot.authStatus !== 'AUTHENTICATED') {
        slot.authStatus = 'AUTHENTICATED';
        addLog('INFO', `[${username}] AuthMe login confirmed! Starting Anti-AFK.`);
        scheduleAntiAfk(slot, bot);
      }
    }
  });

  bot.on('spawn', () => {
    if (bot !== slot.instance) return;
    const firstSpawn = slot.status !== 'CONNECTED';
    slot.status = 'CONNECTED';
    slot.reconnectAttempts = 0;
    slot.lastDisconnectReason = null;
    if (!slot.connectedAt) slot.connectedAt = new Date().toISOString();

    if (bot.entity?.position) {
      const p = bot.entity.position;
      slot.position = {
        x: Number(p.x.toFixed(1)),
        y: Number(p.y.toFixed(1)),
        z: Number(p.z.toFixed(1))
      };
    }
    slot.health = typeof bot.health === 'number' ? Math.round(bot.health) : null;
    slot.food = typeof bot.food === 'number' ? Math.round(bot.food) : null;

    if (firstSpawn) {
      addLog('INFO', `[${username}] Spawned at (${slot.position?.x}, ${slot.position?.y}, ${slot.position?.z})`);
      const hasPass = Boolean((config.authPassword || '').trim());
      if (hasPass) {
        // Fallback: if AuthMe message was custom/missed, try /login after 5s and start Anti-AFK after 10s
        slot.authFallbackTimer = setTimeout(() => {
          if (bot !== slot.instance) return;
          if (!sentRegister && !sentLogin) {
            addLog('INFO', `[${username}] No AuthMe prompt detected in 5s; sending fallback /login.`);
            triggerLogin();
          }
          setTimeout(() => {
            if (bot === slot.instance && slot.status === 'CONNECTED' && !slot.antiAfkTimer && !pendingRejoinAfterReg) {
              scheduleAntiAfk(slot, bot);
            }
          }, 5000);
        }, 5000);
      } else {
        scheduleAntiAfk(slot, bot);
      }
    }
  });

  bot.on('health', () => {
    if (bot !== slot.instance) return;
    slot.health = Math.round(bot.health);
    slot.food = Math.round(bot.food);
  });

  bot.on('death', () => {
    if (bot !== slot.instance) return;
    addLog('WARN', `[${username}] Died; respawning.`);
    setTimeout(() => {
      if (bot === slot.instance) {
        try { bot.respawn(); } catch {}
      }
    }, 1500);
  });

  bot.on('kicked', (reason) => {
    if (bot !== slot.instance) return;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    slot.lastDisconnectReason = `Kicked: ${text}`;
    addLog('WARN', `[${username}] Kicked: ${text}`);
  });

  bot.on('error', (err) => {
    if (bot !== slot.instance) return;
    slot.lastDisconnectReason = err.message || String(err);
    addLog('ERROR', `[${username}] Error: ${slot.lastDisconnectReason}`);
  });

  bot.on('end', (reason) => {
    if (bot !== slot.instance) return;
    const r = reason || slot.lastDisconnectReason || 'Connection closed';
    slot.lastDisconnectReason = r;
    const fastRejoin = pendingRejoinAfterReg;
    addLog('WARN', `[${username}] Disconnected: ${r}`);
    cleanupSlotBot(slot, bot);
    scheduleReconnect(slot, fastRejoin ? 'Rejoining to /login after register' : r, fastRejoin ? 6000 : null);
  });
}

function disconnectBot(username, reason = 'Stopped by user') {
  const slot = botSlots.get(username);
  if (!slot) return;
  slot.manualStop = true;
  clearSlotTimers(slot);
  const bot = slot.instance;
  if (bot) {
    addLog('INFO', `[${username}] Disconnecting (${reason})...`);
    cleanupSlotBot(slot, bot);
    try {
      bot.quit(reason);
    } catch {
      try { bot.end(); } catch {}
    }
  } else {
    slot.status = 'DISCONNECTED';
  }
}

function connectAllStaggered(force = false) {
  clearStaggeredTimers();
  const gap = Math.max(3000, Number(config.joinDelayMs) || 6000);
  let idx = 0;

  for (const [username, slot] of botSlots.entries()) {
    if (force) slot.manualStop = false;
    if (slot.manualStop) continue;
    if (slot.status === 'CONNECTED' || slot.status === 'CONNECTING') continue;

    const delay = idx * gap;
    idx += 1;
    const t = setTimeout(() => {
      if (!slot.manualStop) connectBot(username);
    }, delay);
    staggeredTimers.push(t);
  }
}

function connectIdleBotsStaggered() {
  if (staggeredTimers.length > 0) return;
  const gap = Math.max(3000, Number(config.joinDelayMs) || 6000);
  let idx = 0;

  for (const [username, slot] of botSlots.entries()) {
    if (slot.manualStop || slot.status !== 'DISCONNECTED' || slot.reconnectTimer) continue;
    const delay = idx * gap;
    idx += 1;
    const t = setTimeout(() => {
      if (!slot.manualStop && autoJoin && slot.status === 'DISCONNECTED') {
        connectBot(username);
      }
    }, delay);
    staggeredTimers.push(t);
  }

  if (idx > 0) {
    const clearT = setTimeout(() => {
      staggeredTimers = [];
    }, idx * gap + 1000);
    staggeredTimers.push(clearT);
  }
}

function disconnectAll(reason = 'Stopped all bots') {
  clearStaggeredTimers();
  for (const username of botSlots.keys()) {
    disconnectBot(username, reason);
  }
}

syncSlotsWithConfig();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  const connectedCount = [...botSlots.values()].filter(s => s.status === 'CONNECTED').length;
  res.json({
    ok: true,
    serverStatus: serverState.status,
    botsConnected: connectedCount,
    botsTotal: botSlots.size,
    uptimeSec: Math.floor(process.uptime())
  });
});

app.get('/api/status', (_req, res) => {
  const bots = [...botSlots.values()].map(s => ({
    username: s.username,
    status: s.status,
    authStatus: s.authStatus,
    connectedAt: s.connectedAt,
    position: s.position,
    health: s.health,
    food: s.food,
    lastDisconnectReason: s.lastDisconnectReason,
    reconnectAttempts: s.reconnectAttempts,
    nextReconnectAt: s.nextReconnectAt
  }));

  res.json({
    server: serverState,
    bots,
    autoJoin,
    config: {
      host: config.host,
      port: config.port,
      usernames: config.usernames,
      version: config.version || '',
      authPasswordSet: Boolean((config.authPassword || '').trim()),
      rejoinAfterRegister: Boolean(config.rejoinAfterRegister),
      joinDelayMs: config.joinDelayMs
    },
    logs: logs.slice(-60)
  });
});

app.post('/api/bots/start-all', (_req, res) => {
  connectAllStaggered(true);
  res.json({ ok: true });
});

app.post('/api/bots/stop-all', (_req, res) => {
  disconnectAll('Manual stop all');
  res.json({ ok: true });
});

app.post('/api/bots/:username/start', (req, res) => {
  const name = req.params.username;
  if (!botSlots.has(name)) return res.status(404).json({ ok: false, error: 'Bot not found' });
  connectBot(name);
  res.json({ ok: true });
});

app.post('/api/bots/:username/stop', (req, res) => {
  const name = req.params.username;
  if (!botSlots.has(name)) return res.status(404).json({ ok: false, error: 'Bot not found' });
  disconnectBot(name, 'Manual stop');
  res.json({ ok: true });
});

app.post('/api/autojoin', (req, res) => {
  autoJoin = Boolean(req.body?.autoJoin);
  config.autoJoin = autoJoin;
  saveConfig(config);
  addLog('INFO', `Auto-join set to ${autoJoin ? 'ON' : 'OFF'}`);
  if (autoJoin) {
    connectAllStaggered(true);
  } else {
    clearStaggeredTimers();
    for (const slot of botSlots.values()) {
      if (slot.reconnectTimer) {
        clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = null;
        slot.nextReconnectAt = null;
      }
    }
  }
  res.json({ ok: true, autoJoin });
});

app.post('/api/ping', async (_req, res) => {
  await checkServerStatus();
  res.json({ ok: true, server: serverState });
});

app.post('/api/config', (req, res) => {
  const { host, port, usernames, version, authPassword } = req.body || {};
  const parsedNames = parseUsernames(usernames, null);
  if (!host || !parsedNames) {
    return res.status(400).json({ ok: false, error: 'Host and at least 1 username are required.' });
  }

  config.host = String(host).trim();
  config.port = Number(port) || 25565;
  config.usernames = parsedNames;
  config.version = version && String(version).trim() ? String(version).trim() : false;
  if (typeof authPassword === 'string' && authPassword.trim()) {
    config.authPassword = authPassword.trim();
  }
  saveConfig(config);

  serverState.host = config.host;
  serverState.port = config.port;
  syncSlotsWithConfig();
  addLog('INFO', `Config updated: ${config.usernames.length} bot(s) -> ${config.host}:${config.port}`);

  checkServerStatus();
  res.json({ ok: true });
});

const WEB_PORT = Number(process.env.PORT) || Number(config.webPort) || 3000;
app.listen(WEB_PORT, '0.0.0.0', () => {
  addLog('INFO', `AuthMe Bot Dashboard running on port ${WEB_PORT} (${config.usernames.length} bot(s) configured)`);
  checkServerStatus();
  pingTimer = setInterval(checkServerStatus, Math.max(10000, Number(config.pingIntervalMs) || 15000));
  if (autoJoin) {
    connectAllStaggered(true);
  }
});

process.on('SIGINT', () => {
  if (pingTimer) clearInterval(pingTimer);
  disconnectAll('Process shutdown');
  process.exit(0);
});

process.on('SIGTERM', () => {
  if (pingTimer) clearInterval(pingTimer);
  disconnectAll('Process terminated');
  process.exit(0);
});
