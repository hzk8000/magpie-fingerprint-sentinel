import { ConfigStore, DEFAULT_PORT } from "./config.js";
import { GuardEngine } from "./engine.js";
import { LocalFingerprintDetector } from "./local-detector.js";
import { MagpieClient } from "./magpie-client.js";
import { OnDemandProbe } from "./on-demand-probe.js";
import { reviewPolicy } from "./review-policy.js";
import { startGuardServer } from "./server.js";
import { SessionGuardProxy } from "./session-guard.js";
import { StateStore } from "./storage.js";

function parsePort(val, fallback) {
  const n = Number(val);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return fallback;
}

async function isCompatibleServiceRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/_guard/health`, {
      signal: AbortSignal.timeout(1200),
      redirect: "error",
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.ok === true && data?.app === "magpie-fingerprint-sentinel";
  } catch {
    return false;
  }
}

export async function startGuardService(options = {}) {
  const port = parsePort(options.port ?? process.env.MAGPIE_SENTINEL_PORT, DEFAULT_PORT);
  const dataDir = options.dataDir;
  const pluginAutoCheckBank = typeof options.autoCheckBank === "boolean" ? options.autoCheckBank : undefined;

  let srv = null;
  let engine = null;
  let detector = null;
  let sessionGuard = null;
  let closed = false;
  let booting = null;
  let lastErrMsg = "";

  const ensureRunning = async () => {
    if (closed || srv) return;
    if (await isCompatibleServiceRunning(port)) return;

    const configStore = new ConfigStore(dataDir);
    if (pluginAutoCheckBank !== undefined && !configStore.existsOnDisk()) {
      configStore.config.bank.autoCheck = pluginAutoCheckBank;
    }
    const stateStore = new StateStore(dataDir);
    let eng = null;
    const det = new LocalFingerprintDetector({
      getConfig: () => configStore.get(),
      dataDir,
      onBankUpdated: () => eng?.emitUpdate("bank_updated"),
    });
    const magpieClient = new MagpieClient({
      getConfig: () => configStore.get(),
    });
    const guardProxy = new SessionGuardProxy({
      getBlockedSession: (sessionId) => stateStore.state.blockedSessions?.[sessionId] || null,
      onEvent: () => eng?.emitUpdate("session_guard"),
    });
    const onDemandProbe = new OnDemandProbe({
      fpClient: det, magpieClient, stateStore, getConfig: () => configStore.get(),
      onLunaConfirmed: (event) => eng?.blockTaintedSessions(event),
    });
    eng = new GuardEngine({
      configStore,
      stateStore,
      fpClient: det,
      magpieClient,
      onDemandProbe,
      reviewPolicy,
      sessionGuard: guardProxy,
    });

    try {
      await guardProxy.configure(configStore.get().sessionGuard).catch((err) => {
        console.warn(`[fingerprint-sentinel] Session guard start error: ${err?.message || err}`);
      });
      const started = await startGuardServer({
        port,
        configStore,
        stateStore,
        fpClient: det,
        magpieClient,
        engine: eng,
      });
      if (closed) {
        eng.stop();
        await guardProxy.close().catch(() => {});
        await det.close();
        await started.close();
        return;
      }
      srv = started;
      engine = eng;
      detector = det;
      sessionGuard = guardProxy;
      await onDemandProbe.reconcile();
      if (!closed) engine.start();
    } catch (err) {
      eng.stop();
      await guardProxy.close().catch(() => {});
      await srv?.close();
      srv = null;
      await det.close().catch(() => {});
      if (err?.code === "EADDRINUSE" && (await isCompatibleServiceRunning(port))) {
        return;
      }
      throw err;
    }
  };

  const triggerEnsure = () => {
    if (!booting) {
      booting = ensureRunning().finally(() => {
        booting = null;
      });
    }
    return booting;
  };

  await triggerEnsure();

  const recoveryTimer = setInterval(() => {
    triggerEnsure()
      .then(() => {
        lastErrMsg = "";
      })
      .catch((err) => {
        const msg = err?.message || String(err);
        if (msg !== lastErrMsg) {
          console.warn(`[fingerprint-sentinel] Service recovery: ${msg}`);
          lastErrMsg = msg;
        }
      });
  }, 5000);
  if (typeof recoveryTimer.unref === "function") recoveryTimer.unref();

  return {
    get port() {
      return srv?.port ?? port;
    },
    get role() {
      return srv ? "owner" : "attached";
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(recoveryTimer);
      await booting;
      engine?.stop();
      await sessionGuard?.close().catch(() => {});
      await detector?.close();
      await srv?.close();
      engine = null;
      sessionGuard = null;
      detector = null;
      srv = null;
    },
  };
}

let singletonPromise;

const plugin = {
  id: "magpie-fingerprint-sentinel",
  server: async (_ctx, options = {}) => {
    singletonPromise ??= startGuardService(options).catch((err) => {
      singletonPromise = undefined;
      throw err;
    });
    await singletonPromise;
    return {};
  },
};

export default plugin;
