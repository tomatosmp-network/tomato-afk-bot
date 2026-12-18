const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const express = require('express');
const mineflayer = require('mineflayer');
const mc = require('minecraft-protocol');

const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
  const fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return {
    ...fileCfg,
    host: process.env.MC_HOST || fileCfg.host,
    port: process.env.MC_PORT ? Number(process.env.MC_PORT) : Number(fileCfg.port),
    username: process.env.MC_USERNAME || fileCfg.username,
    auth: process.env.MC_AUTH || fileCfg.auth || 'offline',
    version: process.env.MC_VERSION ? process.env.MC_VERSION : fileCfg.version,
    autoJoin: process.env.AUTO_JOIN !== undefined ? process.env.AUTO_JOIN === 'true' : Boolean(fileCfg.autoJoin),
    loginCommand: process.env.LOGIN_COMMAND !== undefined ? process.env.LOGIN_COMMAND : (fileCfg.loginCommand || '')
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

const MAX_LOGS = 120;
const logs = [];

function addLog(level, message) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message
  };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  const prefix = `[${entry.time.slice(11, 19)}] [${level}]`;
  console.log(`${prefix} ${message}`);
}

// Independent state: SERVER STATUS vs BOT STATUS
const state = {
  server: {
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
  },
  bot: {
    status: 'DISCONNECTED', // CONNECTED | CONNECTING | DISCONNECTED
    username: config.username,
    connectedAt: null,
    position: null,
    health: null,
    food: null,
    lastDisconnectReason: null,
    reconnectAttempts: 0,
    nextReconnectAt: null
  },
  autoJoin: Boolean(config.autoJoin)
};

let botInstance = null;
let antiAfkTimer = null;
let reconnectTimer = null;
let pingTimer = null;
let manualStop = !state.autoJoin;
let pingInFlight = false;

function extractMotd(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return desc.replace(/§[0-9a-fk-or]/gi, '').trim();
  let text = typeof desc.text === 'string' ? desc.text : '';
  if (Array.isArray(desc.extra)) {
    for (const part of desc.extra) {
      text += extractMotd(part);
    }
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
    // No SRV record; fall back to direct host + port
  }
  return { host, port: numericPort || 25565 };
}

async function checkServerStatus() {
  if (pingInFlight) return;
  pingInFlight = true;
  state.server.host = config.host;
  state.server.port = Number(config.port) || 25565;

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

    state.server.lastCheckAt = nowIso;
    state.server.lastSuccessfulCheckAt = nowIso;
    state.server.latencyMs = typeof res.latency === 'number' ? res.latency : Date.now() - start;
    state.server.motd = motd;
    state.server.version = versionName;
    state.server.playersOnline = res.players?.online ?? null;
    state.server.playersMax = res.players?.max ?? null;
    state.server.lastError = null;

    const prevStatus = state.server.status;
    state.server.status = offlineBanner ? 'OFFLINE' : 'ONLINE';

    if (prevStatus !== state.server.status) {
      addLog('INFO', `Server status changed: ${prevStatus} -> ${state.server.status} (${motd || 'no MOTD'})`);
    }

    if (
      state.server.status === 'ONLINE' &&
      state.autoJoin &&
      !manualStop &&
      state.bot.status === 'DISCONNECTED' &&
      !reconnectTimer
    ) {
      connectBot();
    }
  } catch (err) {
    const prevStatus = state.server.status;
    state.server.lastCheckAt = new Date().toISOString();
    state.server.lastError = err.message || 'Ping failed';
    state.server.status = prevStatus === 'UNKNOWN' ? 'UNKNOWN' : 'OFFLINE';
    if (prevStatus !== state.server.status) {
      addLog('WARN', `Server ping failed (${state.server.lastError}); status -> ${state.server.status}`);
    }
  } finally {
    pingInFlight = false;
  }
}

function clearAntiAfk() {
  if (antiAfkTimer) {
    clearTimeout(antiAfkTimer);
    antiAfkTimer = null;
  }
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  state.bot.nextReconnectAt = null;
}

function scheduleAntiAfk(bot) {
  clearAntiAfk();
  const baseMs = Math.max(8000, Number(config.antiAfkIntervalMs) || 25000);
  const jitter = Math.floor((Math.random() - 0.5) * 8000);
  const delay = Math.max(6000, baseMs + jitter);

  antiAfkTimer = setTimeout(() => {
    if (!bot || bot !== botInstance || state.bot.status !== 'CONNECTED') return;

    try {
      const action = Math.floor(Math.random() * 4);
      if (action === 0) {
        const yaw = Math.random() * Math.PI * 2;
        const pitch = (Math.random() - 0.5) * 0.6;
        bot.look(yaw, pitch, false).catch(() => {});
      } else if (action === 1) {
        bot.setControlState('jump', true);
        setTimeout(() => {
          if (bot === botInstance) bot.setControlState('jump', false);
        }, 350);
      } else if (action === 2) {
        bot.setControlState('sneak', true);
        bot.swingArm('right');
        setTimeout(() => {
          if (bot === botInstance) bot.setControlState('sneak', false);
        }, 700);
      } else {
        bot.setControlState('forward', true);
        setTimeout(() => {
          if (bot !== botInstance) return;
          bot.setControlState('forward', false);
          bot.setControlState('back', true);
          setTimeout(() => {
            if (bot === botInstance) bot.setControlState('back', false);
          }, 300);
        }, 300);
      }

      if (bot.entity?.position) {
        const p = bot.entity.position;
        state.bot.position = {
          x: Number(p.x.toFixed(1)),
          y: Number(p.y.toFixed(1)),
          z: Number(p.z.toFixed(1))
        };
      }
      state.bot.health = typeof bot.health === 'number' ? Math.round(bot.health) : state.bot.health;
      state.bot.food = typeof bot.food === 'number' ? Math.round(bot.food) : state.bot.food;
    } catch (err) {
      addLog('WARN', `Anti-AFK step error: ${err.message}`);
    }

    scheduleAntiAfk(bot);
  }, delay);
}

function scheduleReconnect(reason) {
  clearReconnect();
  if (manualStop || !state.autoJoin) return;

  state.bot.reconnectAttempts += 1;
  const base = Math.max(5000, Number(config.reconnectDelayMs) || 15000);
  const maxDelay = Math.max(base, Number(config.maxReconnectDelayMs) || 60000);
  const delay = Math.min(maxDelay, base * Math.pow(1.5, Math.min(state.bot.reconnectAttempts - 1, 5)));
  const roundedMs = Math.round(delay);

  state.bot.nextReconnectAt = new Date(Date.now() + roundedMs).toISOString();
  addLog('INFO', `Reconnecting in ${(roundedMs / 1000).toFixed(0)}s (reason: ${reason})`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    state.bot.nextReconnectAt = null;
    if (!manualStop && state.autoJoin) {
      connectBot();
    }
  }, roundedMs);
}

function cleanupBot(bot) {
  clearAntiAfk();
  if (bot) {
    try {
      bot.removeAllListeners();
    } catch {
      // ignore
    }
  }
  if (bot === botInstance) {
    botInstance = null;
  }
  state.bot.status = 'DISCONNECTED';
  state.bot.connectedAt = null;
  state.bot.position = null;
}

function connectBot() {
  if (botInstance || state.bot.status === 'CONNECTING' || state.bot.status === 'CONNECTED') {
    return;
  }
  clearReconnect();
  manualStop = false;

  state.bot.status = 'CONNECTING';
  state.bot.username = config.username;
  addLog('INFO', `Connecting as ${config.username} to ${config.host}:${config.port}...`);

  const options = {
    host: config.host,
    port: Number(config.port) || 25565,
    username: config.username,
    auth: config.auth || 'offline',
    version: config.version || false,
    hideErrors: false
  };

  let bot;
  try {
    bot = mineflayer.createBot(options);
  } catch (err) {
    state.bot.status = 'DISCONNECTED';
    state.bot.lastDisconnectReason = err.message;
    addLog('ERROR', `Failed to create bot: ${err.message}`);
    scheduleReconnect(err.message);
    return;
  }

  botInstance = bot;

  bot.once('login', () => {
    if (bot !== botInstance) return;
    addLog('INFO', `Logged in as ${bot.username} (protocol ${bot.version}). Waiting for spawn...`);
  });

  bot.on('spawn', () => {
    if (bot !== botInstance) return;
    const firstSpawn = state.bot.status !== 'CONNECTED';
    state.bot.status = 'CONNECTED';
    state.bot.reconnectAttempts = 0;
    state.bot.lastDisconnectReason = null;
    if (!state.bot.connectedAt) {
      state.bot.connectedAt = new Date().toISOString();
    }
    if (bot.entity?.position) {
      const p = bot.entity.position;
      state.bot.position = {
        x: Number(p.x.toFixed(1)),
        y: Number(p.y.toFixed(1)),
        z: Number(p.z.toFixed(1))
      };
    }
    state.bot.health = typeof bot.health === 'number' ? Math.round(bot.health) : null;
    state.bot.food = typeof bot.food === 'number' ? Math.round(bot.food) : null;

    if (firstSpawn) {
      addLog('INFO', `Bot spawned in world at (${state.bot.position?.x}, ${state.bot.position?.y}, ${state.bot.position?.z})`);
      if (config.loginCommand && config.loginCommand.trim()) {
        setTimeout(() => {
          if (bot === botInstance && state.bot.status === 'CONNECTED') {
            bot.chat(config.loginCommand.trim());
            addLog('INFO', 'Sent configured login command.');
          }
        }, 2500);
      }
      scheduleAntiAfk(bot);
    }
  });

  bot.on('health', () => {
    if (bot !== botInstance) return;
    state.bot.health = Math.round(bot.health);
    state.bot.food = Math.round(bot.food);
  });

  bot.on('death', () => {
    if (bot !== botInstance) return;
    addLog('WARN', 'Bot died; requesting respawn.');
    setTimeout(() => {
      if (bot === botInstance) {
        try {
          bot.respawn();
        } catch {
          // ignore
        }
      }
    }, 1500);
  });

  bot.on('kicked', (reason) => {
    if (bot !== botInstance) return;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    state.bot.lastDisconnectReason = `Kicked: ${text}`;
    addLog('WARN', `Bot kicked: ${text}`);
  });

  bot.on('error', (err) => {
    if (bot !== botInstance) return;
    state.bot.lastDisconnectReason = err.message || String(err);
    addLog('ERROR', `Bot error: ${state.bot.lastDisconnectReason}`);
  });

  bot.on('end', (reason) => {
    if (bot !== botInstance) return;
    const r = reason || state.bot.lastDisconnectReason || 'Connection closed';
    state.bot.lastDisconnectReason = r;
    addLog('WARN', `Disconnected: ${r}`);
    cleanupBot(bot);
    scheduleReconnect(r);
  });
}

function disconnectBot(reason = 'Stopped by user') {
  manualStop = true;
  clearReconnect();
  const bot = botInstance;
  if (bot) {
    addLog('INFO', `Disconnecting bot (${reason})...`);
    cleanupBot(bot);
    try {
      bot.quit(reason);
    } catch {
      try {
        bot.end();
      } catch {
        // ignore
      }
    }
  } else {
    state.bot.status = 'DISCONNECTED';
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    serverStatus: state.server.status,
    botStatus: state.bot.status,
    uptimeSec: Math.floor(process.uptime())
  });
});

app.get('/api/status', (_req, res) => {
  res.json({
    server: state.server,
    bot: state.bot,
    autoJoin: state.autoJoin,
    config: {
      host: config.host,
      port: config.port,
      username: config.username,
      auth: config.auth,
      version: config.version || '',
      antiAfkIntervalMs: config.antiAfkIntervalMs,
      reconnectDelayMs: config.reconnectDelayMs
    },
    logs: logs.slice(-50)
  });
});

app.post('/api/bot/start', (_req, res) => {
  manualStop = false;
  connectBot();
  res.json({ ok: true, botStatus: state.bot.status });
});

app.post('/api/bot/stop', (_req, res) => {
  disconnectBot('Manual stop from dashboard');
  res.json({ ok: true, botStatus: state.bot.status });
});

app.post('/api/bot/autojoin', (req, res) => {
  state.autoJoin = Boolean(req.body?.autoJoin);
  config.autoJoin = state.autoJoin;
  saveConfig(config);
  addLog('INFO', `Auto-join set to ${state.autoJoin ? 'ON' : 'OFF'}`);
  if (!state.autoJoin) clearReconnect();
  res.json({ ok: true, autoJoin: state.autoJoin });
});

app.post('/api/ping', async (_req, res) => {
  await checkServerStatus();
  res.json({ ok: true, server: state.server });
});

app.post('/api/config', (req, res) => {
  const { host, port, username, version } = req.body || {};
  if (!host || !username) {
    return res.status(400).json({ ok: false, error: 'Host and username are required.' });
  }
  const parsedPort = Number(port) || 25565;
  config.host = String(host).trim();
  config.port = parsedPort;
  config.username = String(username).trim();
  config.version = version && String(version).trim() ? String(version).trim() : false;
  saveConfig(config);

  state.server.host = config.host;
  state.server.port = config.port;
  state.bot.username = config.username;
  addLog('INFO', `Config updated: ${config.username}@${config.host}:${config.port}`);

  checkServerStatus();
  res.json({ ok: true });
});

const WEB_PORT = Number(process.env.PORT) || Number(config.webPort) || 3000;
app.listen(WEB_PORT, '0.0.0.0', () => {
  addLog('INFO', `Dashboard running on port ${WEB_PORT}`);
  checkServerStatus();
  pingTimer = setInterval(checkServerStatus, Math.max(10000, Number(config.pingIntervalMs) || 15000));
  if (state.autoJoin) {
    connectBot();
  }
});

process.on('SIGINT', () => {
  if (pingTimer) clearInterval(pingTimer);
  disconnectBot('Process shutdown');
  process.exit(0);
});

process.on('SIGTERM', () => {
  if (pingTimer) clearInterval(pingTimer);
  disconnectBot('Process terminated');
  process.exit(0);
});
