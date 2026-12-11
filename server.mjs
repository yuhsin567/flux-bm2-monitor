import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execSync, spawn } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DASHBOARD_PORT = Number(process.env.PORT || 3721);
const DATA_DIR = path.join(__dirname, "data");
const KEY_PATH = path.join(DATA_DIR, "monitor_rsa.pem");
const SETTINGS_PATH = path.join(DATA_DIR, "settings.json");
const PUBLIC_DIR = path.join(__dirname, "public");

const MAX_HISTORY = 1800; // ~45 min at 1.5s interval
const MAX_EVENTS = 100;
const POLL_INTERVAL_MS = 1500;
const DEVICEINFO_INTERVAL_MS = 15000;

const PLATFORM = process.platform; // "win32" | "darwin" | "linux"

function getFluxApiCandidates() {
  const list = [];
  if (process.env.FLUX_API_PATH) {
    list.push(process.env.FLUX_API_PATH);
  }
  const home = os.homedir();
  if (PLATFORM === "win32") {
    list.push(
      "D:\\Program Files\\Beam Studio\\resources\\backend\\flux_api\\flux_api.exe",
      "C:\\Program Files\\Beam Studio\\resources\\backend\\flux_api\\flux_api.exe",
      "C:\\Program Files (x86)\\Beam Studio\\resources\\backend\\flux_api\\flux_api.exe",
      path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "Beam Studio", "resources", "backend", "flux_api", "flux_api.exe")
    );
  } else if (PLATFORM === "darwin") {
    list.push(
      "/Applications/Beam Studio.app/Contents/Resources/backend/flux_api/flux_api",
      path.join(home, "Applications", "Beam Studio.app", "Contents", "Resources", "backend", "flux_api", "flux_api")
    );
  } else {
    // Linux (deb / AppImage unpacked / custom)
    list.push(
      "/opt/Beam Studio/resources/backend/flux_api/flux_api",
      "/usr/lib/beam-studio/resources/backend/flux_api/flux_api",
      "/usr/local/lib/beam-studio/resources/backend/flux_api/flux_api",
      path.join(home, ".local", "share", "beam-studio", "resources", "backend", "flux_api", "flux_api")
    );
  }
  return list;
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadOrCreateRsaKey() {
  if (fs.existsSync(KEY_PATH)) {
    return fs.readFileSync(KEY_PATH, "utf8");
  }
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 1024,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  fs.writeFileSync(KEY_PATH, privateKey, "utf8");
  return privateKey;
}

const DEFAULT_SETTINGS = {
  warnTemp: 34.0,
  critTemp: 38.0,
  minWaterFlow: 10,
  soundEnabled: true,
  notifyEnabled: true,
  machinePassword: "default",
  targetUuid: "",
  lastMachineIp: "",
  softLimitsEnabled: true,
  xMin: 0,
  xMax: 355,
  yMin: 0,
  yMax: 240,
  zMin: 1,
  zMax: 25,
};

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")) };
    }
  } catch (e) {
    console.error("[settings] Failed to load:", e.message);
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(next) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2), "utf8");
}

const rsaKey = loadOrCreateRsaKey();
let settings = loadSettings();

// Shared state broadcast to dashboard clients
const state = {
  backend: {
    status: "starting", // starting | connected | spawning | error
    port: null,
    managedByMonitor: false,
    error: null,
  },
  connection: {
    status: "discovering", // discovering | pairing | connecting | connected | occupied | disconnected | error
    lastUpdate: null,
    error: null,
  },
  discovered: [],
  machine: null, // selected discovered device metadata
  deviceInfo: null, // from `deviceinfo`
  report: null, // latest `play report` device_status
  lastSensors: null, // preserves last known water_temperature / flow / air_flow when machine is IDLE
  extras: {
    doorOpen: null,
    laserPowerMult: null,
    laserSpeedMult: null,
    fanSpeed: null,
  },
  controlMode: {
    active: false,
    busy: false,
    waterPump: false,
    fan: false,
    airPump: false,
    redLight: false,
    pos: { x: null, y: null, z: null },
    autoOffAt: null,
    lastMsg: null,
  },
  analytics: {
    rttMs: null,
    tempRatePerMin: null,
    minsToWarn: null,
    elapsedSec: null,
    etaSec: null,
  },
  camera: {
    status: "off", // off | connecting | connected | error
    mode: "interval", // interval | stream
    intervalMs: 3000,
    streamFps: 0, // 0 = MAX (~8 FPS), or 2 | 4 | 6
    lowRes: true,
    exposure: "auto", // "auto" | number (V4L2 0.1ms units, e.g. 500=1/20s, 200=1/50s, 100=1/100s, 50=1/200s)
    frameCount: 0,
    lastFrameAt: null,
    lastFrameSize: 0,
    fps: null,
    error: null,
  },
  occupiedInfo: null,
  history: [],
  events: [],
};

const sseClients = new Set();

function addEvent(level, message) {
  const evt = {
    ts: Date.now(),
    level, // info | warn | crit | error
    message,
  };
  state.events.unshift(evt);
  if (state.events.length > MAX_EVENTS) {
    state.events.length = MAX_EVENTS;
  }
  broadcast("event", evt);
}

function broadcast(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastState() {
  broadcast("state", {
    backend: state.backend,
    connection: state.connection,
    discovered: state.discovered,
    machine: state.machine,
    deviceInfo: state.deviceInfo,
    report: state.report,
    lastSensors: state.lastSensors,
    extras: state.extras,
    controlMode: state.controlMode,
    analytics: state.analytics,
    camera: state.camera,
    occupiedInfo: state.occupiedInfo,
    settings,
  });
}

// --- Locate or spawn flux_api (Windows / macOS / Linux) ---

let spawnedFluxApi = null;

function findRunningFluxApiPort() {
  // 1. Explicit env override (e.g. FLUX_API_PORT=8000 for standalone fluxghost / Docker)
  if (process.env.FLUX_API_PORT) {
    const p = Number(process.env.FLUX_API_PORT);
    if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  }

  try {
    if (PLATFORM === "win32") {
      const taskOut = execSync('tasklist /FI "IMAGENAME eq flux_api.exe" /FO CSV /NH', {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const pids = [];
      for (const line of taskOut.split(/\r?\n/)) {
        const m = line.match(/"flux_api\.exe","(\d+)"/i);
        if (m) pids.push(m[1]);
      }
      if (pids.length === 0) return null;

      const netOut = execSync("netstat -ano", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of netOut.split(/\r?\n/)) {
        if (!line.includes("LISTENING")) continue;
        for (const pid of pids) {
          if (line.trim().endsWith(` ${pid}`)) {
            const m = line.match(/127\.0\.0\.1:(\d+)/);
            if (m) return Number(m[1]);
          }
        }
      }
    } else if (PLATFORM === "darwin") {
      // macOS: find listening TCP port owned by flux_api (or python running ghost.py)
      const out = execSync("lsof -nP -iTCP -sTCP:LISTEN", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split(/\r?\n/)) {
        if (!/flux_api/i.test(line)) continue;
        const m = line.match(/(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/);
        if (m) return Number(m[1]);
      }
    } else {
      // Linux: prefer `ss -tlnp`, fallback to `lsof`
      try {
        const out = execSync("ss -tlnp", {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const line of out.split(/\r?\n/)) {
          if (!/flux_api|ghost\.py/i.test(line)) continue;
          const m = line.match(/(?:127\.0\.0\.1|0\.0\.0\.0|\*):(\d+)/);
          if (m) return Number(m[1]);
        }
      } catch {
        const out = execSync("lsof -nP -iTCP -sTCP:LISTEN", {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const line of out.split(/\r?\n/)) {
          if (!/flux_api/i.test(line)) continue;
          const m = line.match(/(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/);
          if (m) return Number(m[1]);
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function spawnFluxApi() {
  return new Promise((resolve, reject) => {
    const exePath = getFluxApiCandidates().find((p) => fs.existsSync(p));
    if (!exePath) {
      return reject(
        new Error(
          "找不到 Beam Studio 的 flux_api，請先開啟 Beam Studio，或透過環境變數 FLUX_API_PATH / FLUX_API_PORT 指定"
        )
      );
    }
    state.backend.status = "spawning";
    broadcastState();
    console.log("[flux_api] Spawning:", exePath);

    const child = spawn(exePath, ["--port", "0"], {
      cwd: path.dirname(exePath),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: PLATFORM === "win32",
    });
    spawnedFluxApi = child;

    let resolved = false;
    let buf = "";
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error("啟動 flux_api 超時"));
      }
    }, 15000);

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        if (line.includes('"type"') && line.includes('"ready"')) {
          try {
            const parsed = JSON.parse(line.trim());
            if (parsed.type === "ready" && parsed.port) {
              clearTimeout(timer);
              if (!resolved) {
                resolved = true;
                state.backend.managedByMonitor = true;
                resolve(Number(parsed.port));
              }
            }
          } catch {
            // ignore
          }
        }
      }
    });

    child.on("exit", (code) => {
      console.log("[flux_api] Spawned process exited:", code);
      spawnedFluxApi = null;
      if (!resolved) {
        clearTimeout(timer);
        resolved = true;
        reject(new Error(`flux_api 異常結束 (code ${code})`));
      }
    });
  });
}

async function ensureFluxApiPort() {
  const existing = findRunningFluxApiPort();
  if (existing) {
    state.backend.port = existing;
    state.backend.status = "connected";
    // Preserve managedByMonitor if the running flux_api is the child process we spawned
    state.backend.managedByMonitor = !!(spawnedFluxApi && spawnedFluxApi.exitCode === null && !spawnedFluxApi.killed);
    state.backend.error = null;
    return existing;
  }
  const spawnedPort = await spawnFluxApi();
  state.backend.port = spawnedPort;
  state.backend.status = "connected";
  state.backend.error = null;
  return spawnedPort;
}

// --- FLUX WebSocket Client ---

class FluxMonitorClient {
  constructor() {
    this.discoverWs = null;
    this.discoverKeepAlive = null;
    this.controlWs = null;
    this.controlConnected = false;
    this.needsPairUuids = new Set();
    this.cmdQueue = [];
    this.inFlight = null;
    this.rawInFlight = null;
    this.autoOffTimer = null;
    this.pollTimer = null;
    this.lastDeviceInfoAt = 0;
    this.lastAlertLevel = "normal";
    this.lastStateLabel = null;
    this.jobTrack = { session: null, startTs: null, startProg: null };
    this.reconnecting = false;

    // Camera WebSocket state (independent /ws/camera/<uuid> channel)
    this.cameraWs = null;
    this.cameraConnected = false;
    this.cameraTimer = null;
    this.cameraFrameTimeout = null;
    this.cameraConnectTimeout = null;
    this.cameraStreamWatchdog = null;
    this.cameraStreamFallback = false;
    this.cameraInFlight = false;
    this.cameraExposureDirty = false;
    this.cameraExposureQueue = [];
    this.cameraExposureWaitingAck = false;
    this.cameraSingleShot = false;
    this.cameraTimeoutCount = 0;
    this.cameraAutoRestartAt = 0;
    this.cameraResumeAfterRestart = null;
    this.cameraBuffer = null;
    this.cameraFrameTimes = [];
  }

  async start() {
    try {
      const port = await ensureFluxApiPort();
      console.log(`[monitor] Connected to flux_api on 127.0.0.1:${port}`);
      addEvent("info", `已連線至本機 flux_api (port ${port})`);
      this.connectDiscover(port);
    } catch (e) {
      state.backend.status = "error";
      state.backend.error = e.message;
      state.connection.status = "error";
      state.connection.error = e.message;
      broadcastState();
      console.error("[monitor] Startup error:", e.message);
      setTimeout(() => this.start(), 5000);
    }
  }

  connectDiscover(port) {
    if (this.discoverWs) {
      try { this.discoverWs.close(); } catch {}
    }
    state.connection.status = "discovering";
    broadcastState();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/discover`);
    this.discoverWs = ws;

    ws.onopen = () => {
      console.log("[discover] Listening for FLUX devices...");
      const pokeIp = () => {
        if (this.discoverWs !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ cmd: "poke", ipaddr: settings.lastMachineIp || "127.0.0.1" }));
        } catch {}
      };
      if (settings.lastMachineIp) {
        pokeIp();
        try {
          ws.send(JSON.stringify({ cmd: "poketcp", ipaddr: settings.lastMachineIp }));
        } catch {}
      }
      // Keep /ws/discover alive past fluxghost's 600s idle WebSocketBase.TIMEOUT
      if (this.discoverKeepAlive) clearInterval(this.discoverKeepAlive);
      this.discoverKeepAlive = setInterval(pokeIp, 120000);
    };

    ws.onmessage = (ev) => {
      try {
        const dev = JSON.parse(ev.data);
        if (!dev.uuid) return;
        const idx = state.discovered.findIndex((d) => d.uuid === dev.uuid);
        if (idx >= 0) state.discovered[idx] = dev;
        else state.discovered.push(dev);

        // Pick target device
        const target =
          (settings.targetUuid && state.discovered.find((d) => d.uuid === settings.targetUuid)) ||
          state.discovered.find((d) => d.alive) ||
          dev;

        const isNewTarget = !state.machine || state.machine.uuid !== target.uuid;
        state.machine = target;
        if (target.ipaddr && target.ipaddr !== settings.lastMachineIp) {
          settings.lastMachineIp = target.ipaddr;
          try { saveSettings(settings); } catch {}
        }

        if (isNewTarget || (!this.controlWs && !this.reconnecting)) {
          this.connectMachine(port, target.uuid);
        }
        broadcastState();
      } catch {
        // ignore non-json
      }
    };

    ws.onclose = () => {
      console.log("[discover] Closed, retrying in 4s...");
      if (this.discoverKeepAlive) {
        clearInterval(this.discoverKeepAlive);
        this.discoverKeepAlive = null;
      }
      this.discoverWs = null;
      this.cleanupControl();
      setTimeout(() => this.start(), 4000);
    };

    ws.onerror = () => {
      // handled by onclose
    };
  }

  async pairDevice(port, uuid) {
    return new Promise((resolve) => {
      state.connection.status = "pairing";
      broadcastState();

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/touch`);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve({ auth: false, error: "配對逾時" });
      }, 35000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            uuid,
            key: rsaKey,
            password: settings.machinePassword || "default",
          })
        );
      };

      ws.onmessage = (ev) => {
        clearTimeout(timer);
        try {
          const res = JSON.parse(ev.data);
          ws.close();
          resolve(res);
        } catch {
          ws.close();
          resolve({ auth: false, error: "無效回應" });
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        resolve({ auth: false, error: "無法連線至 /ws/touch" });
      };
    });
  }

  async connectMachine(port, uuid) {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.cleanupControl();

    try {
      if (this.needsPairUuids.has(uuid)) {
        console.log(`[touch] Pairing with ${uuid}...`);
        const touchRes = await this.pairDevice(port, uuid);
        if (!touchRes.auth) {
          state.connection.status = "error";
          state.connection.error = touchRes.error || "機器配對驗證失敗（若機器有設密碼，請在設定中填入密碼）";
          broadcastState();
          this.reconnecting = false;
          setTimeout(() => this.connectMachine(port, uuid), 6000);
          return;
        }
        this.needsPairUuids.delete(uuid);
        console.log(`[touch] Paired successfully with ${uuid}`);
      }

      state.connection.status = "connecting";
      state.connection.error = null;
      broadcastState();

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/control/${uuid}`);
      this.controlWs = ws;

      ws.onopen = () => {
        ws.send(rsaKey);
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        if (msg.status === "connecting") return;

        if (msg.status === "connected") {
          this.controlConnected = true;
          this.reconnecting = false;
          state.connection.status = "connected";
          state.connection.error = null;
          addEvent("info", `已連線至 ${state.machine?.name || uuid} (${state.machine?.ipaddr || "LAN"})`);
          broadcastState();
          this.startPolling();
          if (this.cameraResumeAfterRestart) {
            const resumeOpts = this.cameraResumeAfterRestart;
            this.cameraResumeAfterRestart = null;
            setTimeout(() => {
              if (this.controlConnected && state.camera.status === "off") {
                try { this.startCamera(resumeOpts); } catch {}
              }
            }, 800);
          }
          return;
        }

        if (msg.status === "fatal") {
          console.warn("[control] Fatal:", msg);
          if (msg.error === "AUTH_ERROR") {
            this.needsPairUuids.add(uuid);
            state.connection.status = "pairing";
            state.connection.error = "金鑰尚未授權，正在自動配對...";
          } else {
            state.connection.status = "disconnected";
            state.connection.error = `連線中斷: ${msg.error || "fatal"}`;
          }
          this.rejectInFlight(new Error(msg.error || "fatal"));
          broadcastState();
          return;
        }

        if (msg.status === "pong") return;

        if (msg.status === "raw") {
          if (this.rawInFlight) {
            this.rawInFlight.buf += (msg.text || "");
            if (/ok|error:/i.test(this.rawInFlight.buf)) {
              const cur = this.rawInFlight;
              this.rawInFlight = null;
              clearTimeout(cur.timer);
              cur.resolve(cur.buf.trim());
            }
          }
          return;
        }

        // Resolve current in-flight command
        if (this.inFlight) {
          const cur = this.inFlight;
          this.inFlight = null;
          clearTimeout(cur.timer);
          cur.resolve(msg);
          this.drainQueue();
        }
      };

      ws.onclose = () => {
        const wasConnected = this.controlConnected;
        this.cleanupControl();
        this.reconnecting = false;
        if (wasConnected) {
          addEvent("warn", "與機器的控制連線已中斷，正在自動重連...");
        }
        state.connection.status = "disconnected";
        broadcastState();
        setTimeout(() => {
          if (state.backend.port && state.machine?.uuid) {
            this.connectMachine(state.backend.port, state.machine.uuid);
          }
        }, 3000);
      };

      ws.onerror = () => {
        // handled by onclose
      };
    } catch (e) {
      this.reconnecting = false;
      console.error("[control] connect error:", e.message);
      setTimeout(() => this.connectMachine(port, uuid), 5000);
    }
  }

  cleanupControl() {
    this.controlConnected = false;
    state.controlMode.active = false;
    state.controlMode.busy = false;
    state.controlMode.autoOffAt = null;
    if (this.autoOffTimer) {
      clearTimeout(this.autoOffTimer);
      this.autoOffTimer = null;
    }
    if (this.rawInFlight) {
      clearTimeout(this.rawInFlight.timer);
      this.rawInFlight.reject(new Error("connection closed"));
      this.rawInFlight = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.rejectInFlight(new Error("connection closed"));
    while (this.cmdQueue.length) {
      const item = this.cmdQueue.shift();
      item.reject(new Error("connection closed"));
    }
    if (this.controlWs) {
      try { this.controlWs.close(); } catch {}
      this.controlWs = null;
    }
    this.stopCamera(false);
  }

  rejectInFlight(err) {
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight.reject(err);
      this.inFlight = null;
    }
  }

  sendCommand(cmd, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.controlWs || !this.controlConnected) {
        return reject(new Error("not connected"));
      }
      this.cmdQueue.push({ cmd, timeoutMs, resolve, reject });
      this.drainQueue();
    });
  }

  drainQueue() {
    if (this.inFlight || this.cmdQueue.length === 0) return;
    if (!this.controlWs || !this.controlConnected) return;

    const item = this.cmdQueue.shift();
    item.timer = setTimeout(() => {
      if (this.inFlight === item) {
        this.inFlight = null;
        item.reject(new Error(`timeout: ${item.cmd}`));
        this.drainQueue();
      }
    }, item.timeoutMs);

    this.inFlight = item;
    try {
      this.controlWs.send(item.cmd);
    } catch (e) {
      clearTimeout(item.timer);
      this.inFlight = null;
      item.reject(e);
    }
  }

  startPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollLoop();
  }

  async pollLoop() {
    if (!this.controlConnected) return;
    if (state.controlMode.active) {
      this.pollTimer = setTimeout(() => this.pollLoop(), POLL_INTERVAL_MS);
      return;
    }

    try {
      const t0 = Date.now();
      const rep = await this.sendCommand("play report");
      const now = Date.now();
      state.analytics.rttMs = now - t0;

      if (rep?.status === "ok" && rep.device_status) {
        const ds = rep.device_status;
        state.connection.lastUpdate = now;

        if (ds.st_id === -10 || ds.st_label === "OCCUPIED") {
          state.connection.status = "occupied";
          state.occupiedInfo = ds.info || "其他任務佔用中 (RawTask)";
        } else {
          state.connection.status = "connected";
          state.occupiedInfo = null;
          state.report = ds;

          const hasSensors = typeof ds.water_temperature === "number" || typeof ds.water_flow_freq === "number";
          if (hasSensors) {
            state.lastSensors = {
              ts: now,
              water_temperature: ds.water_temperature,
              water_flow_freq: ds.water_flow_freq,
              air_flow_speed: ds.air_flow_speed,
              fire_detect_switch: ds.fire_detect_switch,
              d: ds.d,
              laser_pwr: ds.laser_pwr,
              traveled: ds.traveled,
            };

            const point = {
              ts: now,
              water_temp: typeof ds.water_temperature === "number" ? Number(ds.water_temperature.toFixed(2)) : null,
              water_flow: typeof ds.water_flow_freq === "number" ? ds.water_flow_freq : null,
              air_flow: typeof ds.air_flow_speed === "number" ? Math.round(ds.air_flow_speed) : null,
              laser_pwr: typeof ds.laser_pwr === "number" ? ds.laser_pwr : null,
              prog: typeof ds.prog === "number" ? Number((ds.prog * 100).toFixed(1)) : null,
              st_id: ds.st_id,
              st_label: ds.st_label,
            };
            state.history.push(point);
            if (state.history.length > MAX_HISTORY) {
              state.history.shift();
            }
            broadcast("point", point);
          }

          // Compute analytics (temp rate, ETA)
          this.updateAnalytics(ds, now);

          // Check state transitions & alerts
          this.evaluateAlerts(ds);
        }
      }

      // Periodically fetch deviceinfo & extra read-only getters
      if (now - this.lastDeviceInfoAt >= DEVICEINFO_INTERVAL_MS || !state.deviceInfo) {
        this.lastDeviceInfoAt = now;
        try {
          const info = await this.sendCommand("deviceinfo");
          if (info?.status === "ok") {
            state.deviceInfo = info;
          }
        } catch {}

        try {
          const door = await this.sendCommand("play get_door_open");
          if (door?.status === "ok") state.extras.doorOpen = door.value === "1" || door.value === 1;
        } catch {}

        try {
          const lp = await this.sendCommand("play get_laser_power");
          if (lp?.status === "ok") state.extras.laserPowerMult = Number(lp.value);
        } catch {}

        try {
          const ls = await this.sendCommand("play get_laser_speed");
          if (ls?.status === "ok") state.extras.laserSpeedMult = Number(ls.value);
        } catch {}

        try {
          const fan = await this.sendCommand("play get_fan");
          if (fan?.status === "ok") state.extras.fanSpeed = Number(fan.value);
        } catch {}
      }

      broadcastState();
    } catch (e) {
      // transient poll error; reconnect handled by ws.onclose
      console.warn("[poll] Error:", e.message);
    }

    if (this.controlConnected) {
      this.pollTimer = setTimeout(() => this.pollLoop(), POLL_INTERVAL_MS);
    }
  }

  updateAnalytics(ds, now) {
    // 1. Water temp rate (°C / min) over last ~60s
    const tempPts = state.history.filter((p) => typeof p.water_temp === "number");
    if (tempPts.length >= 6) {
      const latest = tempPts[tempPts.length - 1];
      const targetTs = latest.ts - 60000;
      let ref = tempPts[0];
      for (let i = tempPts.length - 2; i >= 0; i--) {
        ref = tempPts[i];
        if (ref.ts <= targetTs) break;
      }
      const dtMin = (latest.ts - ref.ts) / 60000;
      if (dtMin >= 0.15) {
        const rate = (latest.water_temp - ref.water_temp) / dtMin;
        state.analytics.tempRatePerMin = Number(rate.toFixed(2));
        if (rate > 0.08 && latest.water_temp < settings.warnTemp) {
          state.analytics.minsToWarn = Math.max(1, Math.round((settings.warnTemp - latest.water_temp) / rate));
        } else {
          state.analytics.minsToWarn = null;
        }
      }
    }

    // 2. Job elapsed & ETA
    if (ds.st_id === 16 && typeof ds.prog === "number") {
      if (this.jobTrack.session !== ds.session || this.jobTrack.startTs === null) {
        this.jobTrack = { session: ds.session, startTs: now, startProg: ds.prog };
      }
      const elapsedSec = Math.round((now - this.jobTrack.startTs) / 1000);
      state.analytics.elapsedSec = elapsedSec;
      const dProg = ds.prog - this.jobTrack.startProg;
      if (elapsedSec >= 5 && dProg > 0.005 && ds.prog < 1) {
        const ratePerSec = dProg / elapsedSec;
        state.analytics.etaSec = Math.round((1 - ds.prog) / ratePerSec);
      } else {
        state.analytics.etaSec = null;
      }
    } else if (ds.st_id === 0 || ds.st_id === 64 || ds.st_id === 128) {
      this.jobTrack = { session: null, startTs: null, startProg: null };
      state.analytics.elapsedSec = null;
      state.analytics.etaSec = null;
    }
  }

  evaluateAlerts(ds) {
    if (ds.st_label && ds.st_label !== this.lastStateLabel) {
      if (this.lastStateLabel !== null) {
        addEvent("info", `機器狀態變更：${this.lastStateLabel} → ${ds.st_label}`);
      }
      this.lastStateLabel = ds.st_label;
    }

    const temp = ds.water_temperature;
    if (typeof temp === "number") {
      let level = "normal";
      if (temp >= settings.critTemp) level = "crit";
      else if (temp >= settings.warnTemp) level = "warn";

      if (level !== this.lastAlertLevel) {
        if (level === "crit") {
          addEvent("crit", `⚠️ 水溫達危險門檻！目前 ${temp.toFixed(1)}°C (門檻 ${settings.critTemp}°C)`);
        } else if (level === "warn") {
          addEvent("warn", `水溫超過警戒線：目前 ${temp.toFixed(1)}°C (門檻 ${settings.warnTemp}°C)`);
        } else if (this.lastAlertLevel !== "normal") {
          addEvent("info", `水溫已恢復正常：${temp.toFixed(1)}°C`);
        }
        this.lastAlertLevel = level;
      }
    }

    if (Array.isArray(ds.error) && ds.error.length > 0) {
      addEvent("crit", `機器回報錯誤：${ds.error.join(", ")}`);
    }
  }

  // --- Hardware Control (Raw Mode) ---

  isFcodeV2() {
    const model = (state.deviceInfo?.model || state.machine?.model || "fbm2").toLowerCase();
    return ["ado1", "ado2", "fbb2", "fhx2rf", "fbm2", "fuv1"].includes(model);
  }

  sendRawCommand(gcode, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      if (!this.controlWs || !this.controlConnected || !state.controlMode.active) {
        return reject(new Error("尚未進入硬體控制模式"));
      }
      if (this.rawInFlight) {
        return reject(new Error("前一個硬體指令仍在執行中"));
      }
      const entry = {
        buf: "",
        resolve,
        reject,
        timer: setTimeout(() => {
          if (this.rawInFlight === entry) {
            this.rawInFlight = null;
            resolve(entry.buf.trim() || "sent");
          }
        }, timeoutMs),
      };
      this.rawInFlight = entry;
      try {
        this.controlWs.send(gcode);
      } catch (e) {
        clearTimeout(entry.timer);
        this.rawInFlight = null;
        reject(e);
      }
    });
  }

  async enterRawMode() {
    if (!this.controlConnected) throw new Error("尚未連線至機器");
    if (state.controlMode.active) return;

    const stId = state.report?.st_id;
    if (stId === 16 || stId === 4 || stId === 18 || stId === 32 || stId === 48) {
      throw new Error("機器目前正在加工或暫停中，為確保安全禁止進入硬體控制模式");
    }

    // Stop polling & wait briefly for any in-flight poll to finish
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    state.controlMode.busy = true;
    broadcastState();

    try {
      // If a previous job is already COMPLETED (64) or ABORTED (128), quit the finished play session first
      if (stId === 64 || stId === 128) {
        await this.sendCommand("play quit", 5000).catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      }

      let res = await this.sendCommand("task raw", 8000);
      if (res?.status !== "ok" && Array.isArray(res?.error) && res.error.includes("RESOURCE_BUSY")) {
        // Re-check status: if COMPLETED/ABORTED, quit and retry once
        const rep = await this.sendCommand("play report", 4000).catch(() => null);
        const curId = rep?.device_status?.st_id;
        if (curId === 64 || curId === 128) {
          await this.sendCommand("play quit", 5000).catch(() => {});
          await new Promise((r) => setTimeout(r, 350));
          res = await this.sendCommand("task raw", 8000);
        }
      }
      if (res?.status !== "ok") {
        throw new Error(`無法進入控制模式：${JSON.stringify(res?.error || res)}`);
      }
      state.controlMode.active = true;
      await this.queryRawPos(false);
      state.controlMode.lastMsg = "已進入硬體控制模式";
      addEvent("info", "已進入遠端硬體控制模式 (RawTask)");
    } finally {
      state.controlMode.busy = false;
      broadcastState();
    }
  }

  async exitRawMode(turnOffAll = true) {
    if (this.autoOffTimer) {
      clearTimeout(this.autoOffTimer);
      this.autoOffTimer = null;
    }
    state.controlMode.autoOffAt = null;

    if (!state.controlMode.active) return;

    state.controlMode.busy = true;
    broadcastState();

    try {
      if (turnOffAll && this.controlConnected) {
        await this.turnAllOffInternal().catch(() => {});
      }
      if (this.controlConnected) {
        await this.sendCommand("task quit", 5000).catch(() => {});
      }
    } finally {
      state.controlMode.active = false;
      state.controlMode.busy = false;
      state.controlMode.waterPump = false;
      state.controlMode.fan = false;
      state.controlMode.airPump = false;
      state.controlMode.redLight = false;
      state.controlMode.pos = { x: null, y: null, z: null };
      state.controlMode.lastMsg = "已結束控制模式並釋放連線";
      addEvent("info", "已退出硬體控制模式，恢復純監控");
      broadcastState();
      if (this.controlConnected) this.startPolling();
    }
  }

  async turnAllOffInternal() {
    const v2 = this.isFcodeV2();
    if (state.controlMode.waterPump) {
      await this.sendRawCommand(v2 ? "M136P2" : "B2");
      state.controlMode.waterPump = false;
    }
    if (state.controlMode.fan) {
      await this.sendRawCommand(v2 ? "M136P6" : "B6");
      state.controlMode.fan = false;
    }
    if (state.controlMode.airPump) {
      await this.sendRawCommand(v2 ? "M136P4" : "B4");
      state.controlMode.airPump = false;
    }
    if (state.controlMode.redLight) {
      await this.sendRawCommand("M136P197");
      state.controlMode.redLight = false;
    }
  }

  setAutoOffTimer(minutes) {
    if (this.autoOffTimer) {
      clearTimeout(this.autoOffTimer);
      this.autoOffTimer = null;
    }
    if (!minutes || minutes <= 0) {
      state.controlMode.autoOffAt = null;
      broadcastState();
      return;
    }
    const ms = minutes * 60 * 1000;
    state.controlMode.autoOffAt = Date.now() + ms;
    addEvent("info", `已設定 ${minutes} 分鐘後自動關閉所有硬體並退出控制模式`);
    this.autoOffTimer = setTimeout(() => {
      addEvent("info", "自動計時結束，正在關閉硬體並釋放控制權...");
      this.exitRawMode(true).catch(() => {});
    }, ms);
    broadcastState();
  }

  async handleJobAction(action) {
    if (!this.controlConnected) throw new Error("尚未連線至機器");
    if (state.controlMode.active) throw new Error("目前在硬體控制模式中，請先結束控制模式");

    if (action === "pause") {
      const res = await this.sendCommand("play pause", 5000);
      if (res?.status !== "ok") throw new Error(`暫停失敗：${JSON.stringify(res?.error || res)}`);
      addEvent("warn", "已從儀表板送出：暫停加工 (play pause)");
      return "已送出暫停指令";
    }
    if (action === "resume") {
      const res = await this.sendCommand("play resume", 5000);
      if (res?.status !== "ok") throw new Error(`繼續失敗：${JSON.stringify(res?.error || res)}`);
      addEvent("info", "已從儀表板送出：繼續加工 (play resume)");
      return "已送出繼續指令";
    }
    if (action === "abort") {
      const res = await this.sendCommand("play abort", 5000);
      if (res?.status !== "ok") throw new Error(`中止失敗：${JSON.stringify(res?.error || res)}`);
      addEvent("crit", "已從儀表板送出：停止中止加工 (play abort)");
      // Wait briefly for ABORTED (128) or COMPLETED (64), then quit to IDLE
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const rep = await this.sendCommand("play report", 4000).catch(() => null);
        const stId = rep?.device_status?.st_id;
        if (stId === 128 || stId === 64) {
          await this.sendCommand("play quit", 5000).catch(() => {});
          break;
        }
        if (stId === 0) break;
      }
      return "已中止工作並回到待機";
    }
    if (action === "quit") {
      const res = await this.sendCommand("play quit", 5000);
      if (res?.status !== "ok") throw new Error(`結束狀態失敗：${JSON.stringify(res?.error || res)}`);
      addEvent("info", "已送出結束工作狀態 (play quit)");
      return "已回到待機狀態";
    }
    throw new Error(`未知的工作指令：${action}`);
  }

  async queryRawPos(waitIdle = false) {
    const deadline = Date.now() + (waitIdle ? 10000 : 100);
    while (true) {
      try {
        const resp = await this.sendRawCommand("?", 3000);
        const m = resp.match(/[MW]Pos:([-\d.]+),([-\d.]+),([-\d.]+)/);
        if (m) {
          state.controlMode.pos = {
            x: Number(Number(m[1]).toFixed(2)),
            y: Number(Number(m[2]).toFixed(2)),
            z: Number(Number(m[3]).toFixed(2)),
          };
        }
        const isIdle = /<Idle\b/i.test(resp);
        if (!waitIdle || isIdle || Date.now() >= deadline) {
          break;
        }
        await new Promise((r) => setTimeout(r, 220));
      } catch {
        break;
      }
    }
  }

  async handleControlAction(action, value) {
    if (action === "enter") {
      await this.enterRawMode();
      return;
    }
    if (action === "exit") {
      await this.exitRawMode(value !== false);
      return;
    }
    if (action === "setTimer") {
      this.setAutoOffTimer(Number(value) || 0);
      return;
    }

    if (!state.controlMode.active) {
      await this.enterRawMode();
    }

    state.controlMode.busy = true;
    broadcastState();
    const v2 = this.isFcodeV2();

    try {
      if (action === "waterPump") {
        const on = !!value;
        await this.sendRawCommand(v2 ? (on ? "M136P1" : "M136P2") : (on ? "B1" : "B2"));
        state.controlMode.waterPump = on;
        state.controlMode.lastMsg = on ? "水冷循環已開啟" : "水冷循環已關閉";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "fan") {
        const on = !!value;
        await this.sendRawCommand(v2 ? (on ? "M136P5" : "M136P6") : (on ? "B5" : "B6"));
        state.controlMode.fan = on;
        state.controlMode.lastMsg = on ? "抽風風扇已開啟" : "抽風風扇已關閉";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "airPump") {
        const on = !!value;
        await this.sendRawCommand(v2 ? (on ? "M136P3" : "M136P4") : (on ? "B3" : "B4"));
        state.controlMode.airPump = on;
        state.controlMode.lastMsg = on ? "輔助氣泵已開啟" : "輔助氣泵已關閉";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "redLight") {
        const on = !!value;
        await this.sendRawCommand(on ? "M136P196" : "M136P197");
        state.controlMode.redLight = on;
        state.controlMode.lastMsg = on ? "紅光定位已開啟" : "紅光定位已關閉";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "looseMotor") {
        await this.sendRawCommand(v2 ? "M137P34" : "B34");
        state.controlMode.lastMsg = "已釋放步進馬達";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "homeXY") {
        state.controlMode.lastMsg = "XY 歸零中，請稍候...";
        broadcastState();
        await this.sendRawCommand("raw home", 25000);
        await this.queryRawPos(true);
        state.controlMode.lastMsg = `XY 軸歸零完成（機械原點 X:${state.controlMode.pos.x ?? "--"}, Y:${state.controlMode.pos.y ?? "--"}）`;
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "homeZ") {
        state.controlMode.lastMsg = "Z 軸歸零中，請稍候...";
        broadcastState();
        await this.sendRawCommand("$HZ", 25000);
        await this.queryRawPos(true);
        state.controlMode.lastMsg = `Z 軸歸零完成（Z:${state.controlMode.pos.z ?? "--"} mm）`;
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "unlock") {
        await this.sendRawCommand("$X", 4000);
        await this.queryRawPos();
        state.controlMode.lastMsg = "已解除鎖定 ($X)";
        addEvent("info", state.controlMode.lastMsg);
      } else if (action === "getPos") {
        await this.queryRawPos();
        state.controlMode.lastMsg = "已更新座標";
      } else if (action === "jog") {
        const dx = Number(value?.x || 0);
        const dy = Number(value?.y || 0);
        const dz = Number(value?.z || 0);
        if (Math.abs(dx) > 100 || Math.abs(dy) > 100 || Math.abs(dz) > 30) {
          throw new Error("單次移動距離超過安全限制（XY ≤ 100mm, Z ≤ 30mm）");
        }
        if (settings.softLimitsEnabled) {
          if (state.controlMode.pos.x == null || state.controlMode.pos.y == null || state.controlMode.pos.z == null) {
            await this.queryRawPos(false);
          }
          const p = state.controlMode.pos;
          if (dx !== 0 && p.x != null) {
            const nx = Number((p.x + dx).toFixed(2));
            if (nx < settings.xMin - 0.05 || nx > settings.xMax + 0.05) {
              throw new Error(`⚠️ 已達 X 軸警戒線！目前 ${p.x} mm，目標 ${nx} mm 超出範圍 [${settings.xMin} ~ ${settings.xMax} mm]`);
            }
          }
          if (dy !== 0 && p.y != null) {
            const ny = Number((p.y + dy).toFixed(2));
            if (ny < settings.yMin - 0.05 || ny > settings.yMax + 0.05) {
              throw new Error(`⚠️ 已達 Y 軸警戒線！目前 ${p.y} mm，目標 ${ny} mm 超出範圍 [${settings.yMin} ~ ${settings.yMax} mm]`);
            }
          }
          if (dz !== 0 && p.z != null) {
            const nz = Number((p.z + dz).toFixed(2));
            if (nz < settings.zMin - 0.05 || nz > settings.zMax + 0.05) {
              throw new Error(`⚠️ 已達 Z 軸警戒線！目前 ${p.z} mm，目標 ${nz} mm 超出範圍 [${settings.zMin} ~ ${settings.zMax} mm]`);
            }
          }
        }
        if (dx !== 0 || dy !== 0) {
          await this.sendRawCommand("G91", 3000);
          let cmd = "G1F3000";
          if (dx !== 0) cmd += `X${Math.round(dx * 1000) / 1000}`;
          if (dy !== 0) cmd += `Y${Math.round(dy * 1000) / 1000}`;
          await this.sendRawCommand(cmd, 10000);
          await this.sendRawCommand("G90", 3000);
          state.controlMode.lastMsg = `已移動 ${dx ? `X${dx > 0 ? "+" : ""}${dx} ` : ""}${dy ? `Y${dy > 0 ? "+" : ""}${dy}` : ""}mm`;
        } else if (dz !== 0) {
          if (v2) {
            await this.sendRawCommand(`M137P184Q${Math.round(dz * 1000) / 1000}`, 10000);
          } else {
            await this.sendRawCommand("G91", 3000);
            await this.sendRawCommand(`G1F600Z${Math.round(dz * 1000) / 1000}`, 10000);
            await this.sendRawCommand("G90", 3000);
          }
          state.controlMode.lastMsg = `已移動 Z${dz > 0 ? "+" : ""}${dz} mm`;
        }
        await this.queryRawPos(true);
      } else if (action === "coolDown") {
        await this.sendRawCommand(v2 ? "M136P1" : "B1");
        state.controlMode.waterPump = true;
        await this.sendRawCommand(v2 ? "M136P5" : "B5");
        state.controlMode.fan = true;
        state.controlMode.lastMsg = "已啟動一鍵散熱（水冷 + 抽風）";
        addEvent("info", state.controlMode.lastMsg);
        if (typeof value === "number" && value > 0) {
          this.setAutoOffTimer(value);
        }
      } else if (action === "allOff") {
        await this.sendRawCommand(v2 ? "M136P2" : "B2");
        await this.sendRawCommand(v2 ? "M136P6" : "B6");
        await this.sendRawCommand(v2 ? "M136P4" : "B4");
        await this.sendRawCommand("M136P197");
        state.controlMode.waterPump = false;
        state.controlMode.fan = false;
        state.controlMode.airPump = false;
        state.controlMode.redLight = false;
        state.controlMode.lastMsg = "已關閉所有硬體輸出";
        addEvent("info", state.controlMode.lastMsg);
      } else {
        throw new Error(`未知操作：${action}`);
      }
    } finally {
      state.controlMode.busy = false;
      broadcastState();
    }
  }

  // --- Camera WebSocket (/ws/camera/<uuid>) ---

  clearCameraTimers() {
    if (this.cameraTimer) {
      clearTimeout(this.cameraTimer);
      this.cameraTimer = null;
    }
    if (this.cameraFrameTimeout) {
      clearTimeout(this.cameraFrameTimeout);
      this.cameraFrameTimeout = null;
    }
    if (this.cameraConnectTimeout) {
      clearTimeout(this.cameraConnectTimeout);
      this.cameraConnectTimeout = null;
    }
    if (this.cameraStreamWatchdog) {
      clearTimeout(this.cameraStreamWatchdog);
      this.cameraStreamWatchdog = null;
    }
    this.cameraInFlight = false;
    this.cameraExposureQueue = [];
    this.cameraExposureWaitingAck = false;
  }

  beginStreamingMode(ws) {
    this.clearCameraTimers();
    this.cameraStreamFallback = false;
    this.cameraStreamFrames = 0;
    this.cameraFrameTimes = [];

    // beamo II (fbm2) lid camera does not push frames on enable_streaming;
    // start continuous back-to-back require_frame pull immediately with zero delay.
    const model = String(state.machine?.model || "").toLowerCase();
    if (model === "fbm2") {
      console.log("[camera] fbm2 detected; using continuous require_frame pull for streaming");
      this.cameraStreamFallback = true;
      this.requestCameraFrame();
      return;
    }

    try {
      ws.send("enable_streaming");
    } catch (e) {
      state.camera.status = "error";
      state.camera.error = `啟動串流失敗: ${e.message}`;
      broadcastState();
      return;
    }
    // For other models, if fewer than 2 native frames arrive within 1.2s, fall back to continuous pull.
    this.armStreamWatchdog(ws);
  }

  armStreamWatchdog(ws) {
    if (this.cameraStreamWatchdog) {
      clearTimeout(this.cameraStreamWatchdog);
      this.cameraStreamWatchdog = null;
    }
    this.cameraStreamWatchdog = setTimeout(() => {
      this.cameraStreamWatchdog = null;
      if (this.cameraWs !== ws || !this.cameraConnected || state.camera.mode !== "stream") return;
      console.log("[camera] enable_streaming no continuous frames; falling back to require_frame pull");
      this.cameraStreamFallback = true;
      this.requestCameraFrame();
    }, 1200);
  }

  enqueueExposureCmds(ws) {
    if (!ws || !this.cameraConnected) return;
    this.cameraExposureDirty = false;
    this.cameraExposureQueue = [];
    if (state.camera.exposure === "auto") {
      this.cameraExposureQueue.push("send_text set_exposure_auto:3");
    } else {
      const val = Math.max(10, Math.min(2000, Math.round(Number(state.camera.exposure))));
      this.cameraExposureQueue.push("send_text set_exposure_auto:1");
      this.cameraExposureQueue.push(`send_text set_exposure:${val}`);
    }
    this.drainExposureQueue(ws);
  }

  drainExposureQueue(ws) {
    if (!ws || this.cameraWs !== ws || !this.cameraConnected) return;
    if (this.cameraExposureWaitingAck) return;
    if (this.cameraExposureQueue.length === 0) {
      if (this.cameraExposureDirty) {
        this.enqueueExposureCmds(ws);
        return;
      }
      if (state.camera.mode === "stream") {
        if (this.cameraStreamFallback && !this.cameraInFlight) {
          this.requestCameraFrame();
        }
      } else if (state.camera.mode === "interval" && !this.cameraInFlight) {
        this.requestCameraFrame();
      }
      return;
    }

    const cmd = this.cameraExposureQueue.shift();
    this.cameraExposureWaitingAck = true;
    try {
      ws.send(cmd);
    } catch {
      this.cameraExposureWaitingAck = false;
      this.cameraExposureQueue = [];
    }
  }

  stopCamera(logEvent = true) {
    const wasInFlight = this.cameraInFlight || this.cameraExposureWaitingAck;
    this.clearCameraTimers();
    const wasConnected = this.cameraConnected;
    this.cameraConnected = false;
    this.cameraSingleShot = false;
    this.cameraTimeoutCount = 0;
    this.cameraFrameTimes = [];

    const ws = this.cameraWs;
    this.cameraWs = null;
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        // Only restore auto-exposure when socket is idle (never while a frame is mid-transfer,
        // which can wedge flux_api's synchronous camera handler into CLOSE_WAIT).
        if (wasConnected && !wasInFlight && state.camera.exposure !== "auto") {
          try { ws.send("send_text set_exposure_auto:3"); } catch {}
          setTimeout(() => { try { ws.close(); } catch {} }, 150);
        } else {
          ws.close();
        }
      } catch {}
    }

    const wasActive = state.camera.status !== "off";
    state.camera.status = "off";
    state.camera.fps = null;
    state.camera.error = null;
    if (wasActive && logEvent) {
      addEvent("info", "已關閉機內鏡頭監看");
    }
    broadcastState();
  }

  startCamera({ mode, intervalMs, lowRes, singleShot = false } = {}) {
    const port = state.backend.port;
    const uuid = state.machine?.uuid;
    if (!port || !uuid) {
      throw new Error("尚未偵測到機器，無法開啟鏡頭");
    }

    if (mode === "interval" || mode === "stream") {
      state.camera.mode = mode;
    }
    if (typeof intervalMs === "number" && intervalMs >= 1000 && intervalMs <= 60000) {
      state.camera.intervalMs = intervalMs;
    }
    if (typeof lowRes === "boolean") {
      state.camera.lowRes = lowRes;
    }

    // Close any previous camera socket cleanly before opening a new one
    this.stopCamera(false);
    this.cameraSingleShot = !!singleShot;
    state.camera.status = "connecting";
    state.camera.error = null;
    broadcastState();

    const wsUrl =
      state.machine?.source === "h2h" && state.machine?.usb_addr != null
        ? `ws://127.0.0.1:${port}/ws/camera/usb/${state.machine.usb_addr}`
        : `ws://127.0.0.1:${port}/ws/camera/${uuid}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.cameraWs = ws;

    this.cameraConnectTimeout = setTimeout(() => {
      if (this.cameraWs !== ws || this.cameraConnected) return;
      console.warn("[camera] Connect timeout (10s)");
      const resumeOpts = { mode: state.camera.mode, intervalMs: state.camera.intervalMs, lowRes: state.camera.lowRes };
      this.stopCamera(false);
      // If monitor owns flux_api, a 10s camera connect timeout means flux_api is holding a stale
      // TCP socket to beamo II (:8888). Self-heal by recycling our own flux_api cleanly.
      if (state.backend.managedByMonitor && spawnedFluxApi && !state.controlMode.active && !state.controlMode.busy && Date.now() - this.cameraAutoRestartAt > 30000) {
        this.cameraAutoRestartAt = Date.now();
        this.cameraResumeAfterRestart = resumeOpts;
        state.camera.status = "connecting";
        state.camera.error = "偵測到後端相機連線卡住，正在自動重置 flux_api 並重連...";
        addEvent("warn", "鏡頭連線逾時，正在自動重置背景 flux_api 以釋放卡住的相機通道...");
        broadcastState();
        this.recycleManagedFluxApi();
        return;
      }
      state.camera.status = "error";
      state.camera.error = "鏡頭連線逾時 (10s)，請重新開啟";
      broadcastState();
    }, 10000);

    ws.onopen = () => {
      if (this.cameraWs !== ws) return;
      try {
        ws.send(rsaKey);
      } catch (e) {
        state.camera.status = "error";
        state.camera.error = `傳送金鑰失敗: ${e.message}`;
        broadcastState();
      }
    };

    ws.onmessage = async (ev) => {
      if (this.cameraWs !== ws) return;

      // Text control message from flux_api
      if (typeof ev.data === "string") {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.status === "connecting" || msg.status === "pong" || msg.status === "frame") {
          return;
        }
        if (msg.status === "ok") {
          if (this.cameraExposureWaitingAck) {
            this.cameraExposureWaitingAck = false;
            this.drainExposureQueue(ws);
          }
          return;
        }
        if (msg.status === "connected") {
          if (this.cameraConnectTimeout) {
            clearTimeout(this.cameraConnectTimeout);
            this.cameraConnectTimeout = null;
          }
          this.cameraConnected = true;
          this.cameraTimeoutCount = 0;
          state.camera.status = "connected";
          state.camera.error = null;
          if (!this.cameraSingleShot) {
            const label =
              state.camera.mode === "stream"
                ? "即時串流 (Streaming)"
                : `定時抓圖 (${(state.camera.intervalMs / 1000).toFixed(0)} 秒)`;
            addEvent("info", `機內鏡頭已連線：${label}`);
          }
          broadcastState();

          if (state.camera.exposure !== "auto") {
            if (state.camera.mode === "stream" && !this.cameraSingleShot) {
              const model = String(state.machine?.model || "").toLowerCase();
              if (model === "fbm2") {
                this.cameraStreamFallback = true;
              }
            }
            this.enqueueExposureCmds(ws);
            return;
          }

          if (state.camera.mode === "stream" && !this.cameraSingleShot) {
            this.beginStreamingMode(ws);
          } else {
            this.requestCameraFrame();
          }
          return;
        }
        if (msg.status === "fatal" || msg.status === "error") {
          const errText = Array.isArray(msg.error) ? msg.error.join(", ") : String(msg.error || msg.status);
          console.warn("[camera] Error:", msg);
          state.camera.error = `鏡頭回應錯誤: ${errText}`;
          if (msg.status === "fatal") {
            state.camera.status = "error";
            this.clearCameraTimers();
            this.cameraConnected = false;
            this.cameraWs = null;
            addEvent("warn", `鏡頭連線中斷: ${errText}`);
          }
          broadcastState();
          return;
        }
        return;
      }

      // Binary JPEG frame
      let buf;
      try {
        if (ev.data instanceof ArrayBuffer) {
          buf = Buffer.from(ev.data);
        } else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
          buf = Buffer.from(await ev.data.arrayBuffer());
        } else if (Buffer.isBuffer(ev.data)) {
          buf = ev.data;
        } else {
          return;
        }
      } catch {
        return;
      }

      if (!buf || buf.length < 100) return;

      if (this.cameraFrameTimeout) {
        clearTimeout(this.cameraFrameTimeout);
        this.cameraFrameTimeout = null;
      }
      if (this.cameraStreamWatchdog) {
        clearTimeout(this.cameraStreamWatchdog);
        this.cameraStreamWatchdog = null;
      }
      this.cameraInFlight = false;
      this.cameraTimeoutCount = 0;
      this.cameraBuffer = buf;

      const now = Date.now();
      state.camera.frameCount += 1;
      state.camera.lastFrameAt = now;
      state.camera.lastFrameSize = buf.length;
      state.camera.error = null;

      // Rolling FPS over last 5 seconds
      this.cameraFrameTimes.push(now);
      while (this.cameraFrameTimes.length > 0 && now - this.cameraFrameTimes[0] > 5000) {
        this.cameraFrameTimes.shift();
      }
      if (this.cameraFrameTimes.length >= 2) {
        const spanSec = (this.cameraFrameTimes[this.cameraFrameTimes.length - 1] - this.cameraFrameTimes[0]) / 1000;
        state.camera.fps = spanSec > 0 ? Number(((this.cameraFrameTimes.length - 1) / spanSec).toFixed(1)) : null;
      }

      broadcast("camera_frame", {
        frameCount: state.camera.frameCount,
        ts: now,
        size: buf.length,
        fps: state.camera.fps,
      });

      if (this.cameraSingleShot) {
        this.stopCamera(false);
        return;
      }

      if (this.cameraConnected && this.cameraWs === ws) {
        if (this.cameraExposureDirty) {
          this.enqueueExposureCmds(ws);
          return;
        }
        if (state.camera.mode === "interval") {
          this.cameraTimer = setTimeout(() => this.requestCameraFrame(), state.camera.intervalMs);
        } else if (state.camera.mode === "stream") {
          if (this.cameraStreamFallback) {
            const targetFps = Number(state.camera.streamFps || 0);
            if (targetFps <= 0) {
              this.requestCameraFrame();
            } else {
              const targetPeriod = Math.round(1000 / targetFps);
              const elapsed = this.cameraReqSentAt ? now - this.cameraReqSentAt : 0;
              const delay = Math.max(0, targetPeriod - elapsed);
              if (delay === 0) {
                this.requestCameraFrame();
              } else {
                this.cameraTimer = setTimeout(() => this.requestCameraFrame(), delay);
              }
            }
          } else {
            this.cameraStreamFrames = (this.cameraStreamFrames || 0) + 1;
            if (this.cameraStreamFrames < 2) {
              this.armStreamWatchdog(ws);
            }
          }
        }
      }
    };

    ws.onclose = () => {
      if (this.cameraWs !== ws) return;
      this.clearCameraTimers();
      this.cameraConnected = false;
      this.cameraWs = null;
      if (state.camera.status !== "off" && state.camera.status !== "error") {
        state.camera.status = "off";
        state.camera.fps = null;
        broadcastState();
      }
    };

    ws.onerror = () => {
      if (this.cameraWs !== ws) return;
      state.camera.status = "error";
      state.camera.error = "無法連線至 /ws/camera";
      broadcastState();
    };
  }

  recycleManagedFluxApi() {
    if (!state.backend.managedByMonitor || !spawnedFluxApi) return;
    console.log("[flux_api] Recycling managed flux_api to clear stale camera socket...");
    if (this.discoverKeepAlive) {
      clearInterval(this.discoverKeepAlive);
      this.discoverKeepAlive = null;
    }
    if (this.discoverWs) {
      try {
        this.discoverWs.onclose = null;
        this.discoverWs.close();
      } catch {}
      this.discoverWs = null;
    }
    this.cleanupControl();
    try { spawnedFluxApi.kill(); } catch {}
    spawnedFluxApi = null;
    state.backend.port = null;
    state.backend.status = "spawning";
    state.discovered = [];
    broadcastState();
    setTimeout(() => this.start(), 1200);
  }

  requestCameraFrame() {
    if (!this.cameraWs || !this.cameraConnected || this.cameraInFlight || this.cameraExposureWaitingAck) return;
    if (this.cameraTimer) {
      clearTimeout(this.cameraTimer);
      this.cameraTimer = null;
    }

    this.cameraInFlight = true;
    this.cameraReqSentAt = Date.now();
    const cmd = state.camera.lowRes ? "require_frame l" : "require_frame";
    try {
      this.cameraWs.send(cmd);
    } catch (e) {
      this.cameraInFlight = false;
      state.camera.error = `請求畫面失敗: ${e.message}`;
      broadcastState();
      return;
    }

    // Safety timeout: never spam the machine if it is busy
    this.cameraFrameTimeout = setTimeout(() => {
      this.cameraInFlight = false;
      this.cameraTimeoutCount += 1;
      if (this.cameraSingleShot) {
        state.camera.error = "單拍逾時（機台可能忙碌中）";
        this.stopCamera(false);
        return;
      }
      if (this.cameraTimeoutCount >= 3) {
        if (state.backend.managedByMonitor && spawnedFluxApi && !state.controlMode.active && !state.controlMode.busy && Date.now() - this.cameraAutoRestartAt > 30000) {
          const resumeOpts = { mode: state.camera.mode, intervalMs: state.camera.intervalMs, lowRes: state.camera.lowRes };
          this.cameraAutoRestartAt = Date.now();
          this.cameraResumeAfterRestart = resumeOpts;
          this.stopCamera(false);
          state.camera.status = "connecting";
          state.camera.error = "連續取圖逾時，正在自動重置 flux_api 並恢復鏡頭...";
          addEvent("warn", "連續 3 次取圖逾時，自動重置背景 flux_api 以恢復鏡頭");
          broadcastState();
          this.recycleManagedFluxApi();
          return;
        }
        state.camera.error = "連續 3 次取圖逾時，已自動關閉鏡頭以免影響機台工作";
        addEvent("warn", state.camera.error);
        const errCopy = state.camera.error;
        this.stopCamera(false);
        state.camera.status = "error";
        state.camera.error = errCopy;
        broadcastState();
        return;
      }
      state.camera.error = `等待畫面逾時 (${this.cameraTimeoutCount}/3)，稍後自動重試...`;
      broadcastState();
      if (this.cameraConnected) {
        if (state.camera.mode === "interval") {
          this.cameraTimer = setTimeout(() => this.requestCameraFrame(), Math.max(state.camera.intervalMs, 5000));
        } else if (state.camera.mode === "stream" && this.cameraStreamFallback) {
          this.cameraTimer = setTimeout(() => this.requestCameraFrame(), 1500);
        }
      }
    }, 8000);
  }

  handleCameraAction(payload = {}) {
    const { action, mode, intervalMs, lowRes } = payload;

    if (action === "stop") {
      this.stopCamera(true);
      return "已關閉機內鏡頭";
    }

    if (action === "start") {
      this.startCamera({ mode, intervalMs, lowRes, singleShot: false });
      return "正在開啟機內鏡頭...";
    }

    if (action === "setMode") {
      if (mode !== "interval" && mode !== "stream") {
        throw new Error("無效的鏡頭模式");
      }
      const prevMode = state.camera.mode;
      state.camera.mode = mode;

      if (!this.cameraWs || state.camera.status === "off") {
        // Switching mode while off: start camera in the requested mode directly
        this.startCamera({ mode, intervalMs, lowRes, singleShot: false });
        return mode === "stream" ? "已切換並啟動即時串流" : "已切換並啟動定時抓圖";
      }

      if (mode === "stream" && prevMode !== "stream" && this.cameraConnected) {
        // Upgrade active interval socket to streaming directly
        this.beginStreamingMode(this.cameraWs);
        addEvent("info", "機內鏡頭切換為即時串流 (Streaming)");
        broadcastState();
        return "已切換為即時串流";
      }

      if (mode === "interval" && prevMode === "stream") {
        // If we were using pull-based streaming (fbm2), switch directly on the existing socket
        // without closing/reopening /ws/camera (avoids flux_api CLOSE_WAIT stalls).
        if (this.cameraStreamFallback && this.cameraConnected && this.cameraWs) {
          if (this.cameraTimer) {
            clearTimeout(this.cameraTimer);
            this.cameraTimer = null;
          }
          this.cameraFrameTimes = [];
          state.camera.fps = null;
          if (typeof intervalMs === "number" && intervalMs >= 1000 && intervalMs <= 60000) {
            state.camera.intervalMs = intervalMs;
          }
          if (!this.cameraInFlight && !this.cameraExposureWaitingAck) {
            this.cameraTimer = setTimeout(() => this.requestCameraFrame(), state.camera.intervalMs);
          }
          addEvent("info", `機內鏡頭切回定時抓圖 (${(state.camera.intervalMs / 1000).toFixed(0)} 秒)`);
          broadcastState();
          return "已切回定時抓圖模式";
        }
        // Native enable_streaming has no disable command; reconnect cleanly in interval mode
        this.startCamera({ mode: "interval", intervalMs, lowRes, singleShot: false });
        return "已切回定時抓圖模式";
      }

      broadcastState();
      return "已更新鏡頭模式";
    }

    if (action === "setInterval") {
      const ms = Number(intervalMs);
      if (!Number.isFinite(ms) || ms < 1000 || ms > 60000) {
        throw new Error("更新間隔需介於 1～60 秒");
      }
      state.camera.intervalMs = ms;
      if (this.cameraConnected && state.camera.mode === "interval" && !this.cameraInFlight) {
        this.clearCameraTimers();
        this.cameraTimer = setTimeout(() => this.requestCameraFrame(), ms);
      }
      broadcastState();
      return `定時抓圖間隔已設為 ${(ms / 1000).toFixed(0)} 秒`;
    }

    if (action === "setStreamFps") {
      const fps = Number(payload.streamFps);
      if (!Number.isFinite(fps) || fps < 0 || fps > 15) {
        throw new Error("FPS 上限需為 0 (MAX) 或 1～15");
      }
      state.camera.streamFps = Math.round(fps);
      this.cameraFrameTimes = [];
      broadcastState();
      return state.camera.streamFps === 0
        ? "串流幀率已設為 MAX (最高約 8 FPS)"
        : `串流幀率上限已設為 ${state.camera.streamFps} FPS`;
    }

    if (action === "setLowRes") {
      state.camera.lowRes = !!lowRes;
      broadcastState();
      if (this.cameraConnected && state.camera.mode === "interval" && !this.cameraInFlight) {
        this.requestCameraFrame();
      }
      return state.camera.lowRes ? "已切換為流暢畫質 (低解析)" : "已切換為高畫質 (原圖)";
    }

    if (action === "setExposure") {
      const exp = payload.exposure;
      if (exp === "auto") {
        state.camera.exposure = "auto";
      } else {
        const val = Number(exp);
        if (!Number.isFinite(val) || val < 10 || val > 2000) {
          throw new Error("曝光值需為 auto 或 10～2000");
        }
        state.camera.exposure = Math.round(val);
      }
      if (this.cameraConnected && this.cameraWs) {
        if (this.cameraTimer) {
          clearTimeout(this.cameraTimer);
          this.cameraTimer = null;
        }
        this.cameraExposureDirty = true;
        if (!this.cameraInFlight && !this.cameraExposureWaitingAck) {
          this.enqueueExposureCmds(this.cameraWs);
        }
      }
      broadcastState();
      return state.camera.exposure === "auto"
        ? "快門已切換為自動曝光 (AE)"
        : `快門已設為約 1/${Math.round(10000 / state.camera.exposure)} 秒 (曝光 ${state.camera.exposure})`;
    }

    if (action === "snap") {
      if (this.cameraConnected) {
        if (state.camera.mode === "interval") {
          this.requestCameraFrame();
          return "正在刷新畫面...";
        }
        return "目前已在串流模式中";
      }
      this.startCamera({ mode: "interval", lowRes, singleShot: true });
      return "正在單拍一張畫面...";
    }

    throw new Error(`未知的鏡頭指令: ${action}`);
  }
}

const monitor = new FluxMonitorClient();

// --- HTTP Server ---

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${DASHBOARD_PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const htmlPath = path.join(PUBLIC_DIR, "index.html");
    fs.readFile(htmlPath, (err, content) => {
      if (err) {
        res.writeHead(500);
        res.end("Missing public/index.html");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(content);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, {
      ...state,
      settings,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: init\ndata: ${JSON.stringify({ ...state, settings })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/camera/frame") {
    if (!monitor.cameraBuffer) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("No camera frame available yet");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "image/jpeg",
      "Content-Length": monitor.cameraBuffer.length,
      "Cache-Control": "no-store, no-cache, must-revalidate",
    });
    res.end(monitor.cameraBuffer);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/camera") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        const msg = monitor.handleCameraAction(payload);
        sendJson(res, 200, { ok: true, message: msg, camera: state.camera });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/job") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { action } = JSON.parse(body || "{}");
        const msg = await monitor.handleJobAction(action);
        sendJson(res, 200, { ok: true, message: msg });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/control") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { action, value } = JSON.parse(body || "{}");
        await monitor.handleControlAction(action, value);
        sendJson(res, 200, { ok: true, controlMode: state.controlMode });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/settings") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const patch = JSON.parse(body || "{}");
        const next = { ...settings };
        if (typeof patch.warnTemp === "number" && patch.warnTemp >= 10 && patch.warnTemp <= 60) {
          next.warnTemp = patch.warnTemp;
        }
        if (typeof patch.critTemp === "number" && patch.critTemp >= 10 && patch.critTemp <= 60) {
          next.critTemp = patch.critTemp;
        }
        if (typeof patch.minWaterFlow === "number" && patch.minWaterFlow >= 0) {
          next.minWaterFlow = patch.minWaterFlow;
        }
        if (typeof patch.soundEnabled === "boolean") next.soundEnabled = patch.soundEnabled;
        if (typeof patch.notifyEnabled === "boolean") next.notifyEnabled = patch.notifyEnabled;
        if (typeof patch.machinePassword === "string") next.machinePassword = patch.machinePassword;
        if (typeof patch.targetUuid === "string") next.targetUuid = patch.targetUuid;
        if (typeof patch.softLimitsEnabled === "boolean") next.softLimitsEnabled = patch.softLimitsEnabled;
        const limitKeys = ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"];
        for (const k of limitKeys) {
          if (typeof patch[k] === "number" && Number.isFinite(patch[k])) {
            next[k] = patch[k];
          }
        }
        if (next.xMin >= next.xMax || next.yMin >= next.yMax || next.zMin >= next.zMax) {
          return sendJson(res, 400, { ok: false, error: "各軸最小值必須小於最大值" });
        }

        settings = next;
        saveSettings(settings);
        broadcastState();
        sendJson(res, 200, { ok: true, settings });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/export.csv") {
    const header = "timestamp,iso_time,water_temp_c,water_flow_hz,air_flow_speed,laser_pwr,progress_pct,status\n";
    const rows = state.history.map((p) =>
      [
        p.ts,
        new Date(p.ts).toISOString(),
        p.water_temp ?? "",
        p.water_flow ?? "",
        p.air_flow ?? "",
        p.laser_pwr ?? "",
        p.prog ?? "",
        p.st_label ?? "",
      ].join(",")
    );
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="beamo-telemetry-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv"`,
    });
    res.end(header + rows.join("\n"));
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

async function shutdown() {
  console.log("\n[monitor] Shutting down...");
  monitor.stopCamera(false);
  if (state.controlMode.active) {
    await monitor.exitRawMode(true).catch(() => {});
  }
  monitor.cleanupControl();
  if (monitor.discoverWs) {
    try { monitor.discoverWs.close(); } catch {}
  }
  if (spawnedFluxApi) {
    try { spawnedFluxApi.kill(); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

server.listen(DASHBOARD_PORT, "0.0.0.0", () => {
  console.log(`\n================================================`);
  console.log(`  FLUX beamo II 即時系統監控儀表板已啟動`);
  console.log(`  本機開啟：http://127.0.0.1:${DASHBOARD_PORT}`);
  for (const ip of getLanIps()) {
    console.log(`  區網開啟：http://${ip}:${DASHBOARD_PORT}`);
  }
  console.log(`================================================\n`);
  monitor.start();
});
