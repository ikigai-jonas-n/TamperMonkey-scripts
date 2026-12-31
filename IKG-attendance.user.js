// ==UserScript==
    // @name         [7.154] IKG Attendance Pro (Autopilot & Alarms)
    // @namespace    http://tampermonkey.net/
    // @version      7.154
    // @updateURL    https://gist.githubusercontent.com/ikigai-jonas-n/f532c3a6c1b3cdeb7d6bbbfba3ecfd0e/raw/IKG-attendance.user.js
    // @downloadURL  https://gist.githubusercontent.com/ikigai-jonas-n/f532c3a6c1b3cdeb7d6bbbfba3ecfd0e/raw/IKG-attendance.user.js
    // @description  Full Auto-Login, Keep-Alive Token, GCal/Mac Alarms, Deel PTO Sync, and Modern UI.
    // @author       JonasNg
    // @match        *://attendance.iki-utl.cc/*
    // @match        *://accounts.google.com/*
    // @match        *://ikg.deel.team/*
    // @grant        GM_addStyle
    // @grant        GM_xmlhttpRequest
    // @grant        GM_setValue
    // @grant        GM_getValue
    // @grant        GM_addValueChangeListener
    // @grant        GM_removeValueChangeListener
    // @grant        GM_openInTab
    // @grant        GM_info
    // @grant        unsafeWindow
    // @connect      gist.github.com
    // @connect      gist.githubusercontent.com
    // @connect      github.com
    // @connect      ikg.deel.team
    // @connect      cdn.jsdelivr.net
    // @connect      date.nager.at
    // @connect      script.google.com
    // @run-at       document-start
    // @noframes
    // ==/UserScript==

    (function () {
      "use strict";

      const SSO_TRIGGER_WINDOW_MS = 60000;
      const isUntriggeredGoogleAccounts = () =>
        location.hostname === "accounts.google.com" && Date.now() - GM_getValue("IKG_SSO_TRIGGERED", 0) > SSO_TRIGGER_WINDOW_MS;
      if (isUntriggeredGoogleAccounts()) return;

      // ==========================================
      // 0. STRUCTURED TELEMETRY ENGINE
      // ==========================================
      const IkgLog = {
        formatTime: () => {
          const d = new Date();
          const pad = (n, len = 2) => String(n).padStart(len, "0");
          return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
        },
        _log: (level, msg, data) => {
          const prefix = `%c[IKG] [${IkgLog.formatTime()}] [${level.padEnd(5)}]`;
          let color = "color: #94A3B8;";
          if (level === "INFO") color = "color: #3B82F6; font-weight: bold;";
          if (level === "DEBUG") color = "color: #10B981;";
          if (level === "WARN") color = "color: #F59E0B; font-weight: bold;";
          if (level === "ERROR") color = "color: #EF4444; font-weight: bold;";

          if (data !== undefined) console.log(`${prefix} ${msg}`, color, data);
          else console.log(`${prefix} ${msg}`, color);
        },
        info: (msg, data) => IkgLog._log("INFO", msg, data),
        debug: (msg, data) => IkgLog._log("DEBUG", msg, data),
        warn: (msg, data) => IkgLog._log("WARN", msg, data),
        error: (msg, data) => IkgLog._log("ERROR", msg, data),
      };

      const GM_REQUEST_LOG_LIMIT = 200;
      const gmRequestLog = [];
      const GM_REQUEST_TIMEOUT_MS = 20000;
      const GM_REQUEST_WATCHDOG_SLACK_MS = 1000;
      const gmRequest = (source, label, opts) => {
        const timeoutMs = opts.timeout || GM_REQUEST_TIMEOUT_MS;
        const entry = { source, label, sentAt: Date.now(), firstByteAt: null, doneAt: null, outcome: "pending" };
        gmRequestLog.push(entry);
        if (gmRequestLog.length > GM_REQUEST_LOG_LIMIT) gmRequestLog.shift();
        let watchdog = null;
        const settle = (outcome, handler) => (...args) => {
          if (entry.doneAt) return undefined;
          clearTimeout(watchdog);
          entry.doneAt = Date.now();
          entry.outcome = outcome;
          return handler?.(...args);
        };
        const onTimeout = settle("timeout", opts.ontimeout || opts.onerror);
        const handle = GM_xmlhttpRequest({
          ...opts,
          timeout: timeoutMs,
          onreadystatechange: (res) => {
            if (res.readyState >= 2 && !entry.firstByteAt) entry.firstByteAt = Date.now();
            opts.onreadystatechange?.(res);
          },
          onload: settle("ok", opts.onload),
          onerror: settle("error", opts.onerror),
          ontimeout: onTimeout,
          onabort: settle("abort", opts.onabort || opts.onerror),
        });
        watchdog = setTimeout(() => {
          if (entry.doneAt) return;
          onTimeout({ status: 0, timeout: true });
          try {
            handle?.abort?.();
          } catch {}
        }, timeoutMs + GM_REQUEST_WATCHDOG_SLACK_MS);
        return handle;
      };
      const gmRequestTimings = (sinceMs) =>
        gmRequestLog
          .filter((e) => e.sentAt >= sinceMs)
          .map((e) => ({
            source: e.source,
            request: e.label,
            sentMs: e.sentAt - sinceMs,
            firstByteMs: e.firstByteAt ? e.firstByteAt - sinceMs : null,
            doneMs: e.doneAt ? e.doneAt - sinceMs : null,
            outcome: e.outcome,
          }));

      const RUNTIME_VER = (typeof GM_info !== "undefined" && GM_info.script) ? GM_info.script.version : "7.118";
      IkgLog.info(`Attendance Pro Script Initialized v${RUNTIME_VER} (CSP Worker Bypass)`);

      // @@login-guard:start — pure auto-login loop breaker; tested by IKG-attendance.login-guard.test.mjs
      const IkgLoginGuard = (() => {
        const AUTO_LOGIN_MAX = 2;
        const AUTO_LOGIN_WINDOW_MS = 5 * 60e3;
        const CALLBACK_MARKERS = ["code", "state", "token", "callback", "sso", "saml"];
        const JWT_RE = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/;
        const EMPTY_VALUES = new Set(["", "null", "undefined"]);

        const allowAutoLogin = (history, nowMs, { max = AUTO_LOGIN_MAX, windowMs = AUTO_LOGIN_WINDOW_MS } = {}) => {
          const recent = (Array.isArray(history) ? history : []).filter((t) => Number.isFinite(t) && nowMs - t < windowMs);
          if (recent.length >= max) return { allowed: false, history };
          return { allowed: true, history: [...recent, nowMs] };
        };

        const isSsoCallbackUrl = (url) => {
          try {
            const u = new URL(url);
            const segments = u.pathname.toLowerCase().split("/");
            return CALLBACK_MARKERS.some((m) => u.searchParams.has(m) || segments.includes(m));
          } catch (e) {
            return false;
          }
        };

        const isJwt = (value) => typeof value === "string" && JWT_RE.test(value);

        const jwtExpiryMs = (token) => {
          try {
            const exp = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp;
            return Number.isFinite(exp) ? exp * 1000 : null;
          } catch (e) {
            return null;
          }
        };

        const pickDeelToken = (candidates, nowMs) => {
          for (const { source, value } of candidates) {
            const token = typeof value === "string" ? value.trim().replace(/^"(.*)"$/, "$1") : "";
            if (EMPTY_VALUES.has(token)) continue;
            const expMs = isJwt(token) ? jwtExpiryMs(token) : null;
            if (expMs !== null && expMs <= nowMs) continue;
            return { source, value: token };
          }
          return null;
        };

        return { allowAutoLogin, isSsoCallbackUrl, isJwt, pickDeelToken };
      })();
      // @@login-guard:end

      const AUTOPILOT_KEY = "IKG_AUTOPILOT";
      const autopilotPrefs = () => ({ attendance: true, deel: true, ...(GM_getValue(AUTOPILOT_KEY, null) || {}) });

      // ==========================================
      // 1. GOOGLE SSO AUTOPILOT (Bypasses Worker CSP)
      // ==========================================
      if (location.hostname === "accounts.google.com") {
        const lastSSOClick = GM_getValue("IKG_SSO_TRIGGERED", 0);

        // 🛡️ SECURITY: Only run if the Attendance portal triggered this within the last 60 seconds
        if (Date.now() - lastSSOClick > SSO_TRIGGER_WINDOW_MS) {
          return; // Exit silently. Let the user use their normal Google accounts elsewhere.
        }

        const ssoGate = IkgLoginGuard.allowAutoLogin(GM_getValue("IKG_SSO_CLICKS", []), Date.now());
        if (!ssoGate.allowed) {
          GM_setValue("IKG_SSO_TRIGGERED", 0);
          IkgLog.warn("⛔ Google auto-pick paused (looping) — pick the account manually");
          return;
        }

        IkgLog.info("Attendance-triggered SSO detected. Engaging Autopilot.");
        const attemptSSOClick = () => {
          const targetEmail = document.querySelector(
            '[data-email$="@ikigai.team"]',
          );
          if (targetEmail) {
            const clickable = targetEmail.closest('[role="link"]');
            if (clickable) {
              IkgLog.debug("Target email found. Simulatin' click.");
              GM_setValue("IKG_SSO_TRIGGERED", 0); // Clear the flag instantly
              GM_setValue("IKG_SSO_CLICKS", ssoGate.history);
              clickable.click();
              return true;
            }
          }
          return false;
        };

        const initGoogleAutopilot = () => {
          if (attemptSSOClick()) return;
          IkgLog.debug("Attaching SSO Observer.");
          const obs = new MutationObserver(() => {
            if (attemptSSOClick()) {
              obs.disconnect();
            }
          });
          obs.observe(document.body, { childList: true, subtree: true });
        };

        if (document.body) initGoogleAutopilot();
        else document.addEventListener("DOMContentLoaded", initGoogleAutopilot);

        return; // <-- CRITICAL: Stops execution here so the Worker isn't created on Google's domain.
      }

      // ==========================================
      // 1.5 DEEL PTO TOKEN SNATCHER (Cross-Tab Bridge)
      // ==========================================
      if (location.hostname === "ikg.deel.team") {
        IkgLog.info("Deel Domain Detected. Hunting for Auth Token...");
        const DEEL_AUTOCLICKED_KEY = "IKG_DEEL_AUTOCLICKED";
        const LOGIN_BUTTON_SETTLE_MS = 1500;
        const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
        let headerToken = null;
        let tokenSent = false;
        let loginButtonSeenAt = 0;
        let pausedLogged = false;
        let deelObserver = null;

        const storageCandidates = (onlyJwtKeys) => {
          const out = [];
          for (const [label, store] of [["localStorage", localStorage], ["sessionStorage", sessionStorage]]) {
            try {
              if (!onlyJwtKeys) out.push({ source: `${label}.token`, value: store.getItem("token") });
              else for (let i = 0; i < store.length; i++) {
                const key = store.key(i);
                const value = store.getItem(key);
                if (key !== "token" && IkgLoginGuard.isJwt(value)) out.push({ source: `${label}.${key}`, value });
              }
            } catch (e) { /* storage blocked */ }
          }
          return out;
        };

        const cookieCandidates = () =>
          document.cookie.split(";").map((c) => c.trim().split("="))
            .filter(([key]) => key === "token" || key === "auth-token")
            .map(([key, ...rest]) => ({ source: `cookie.${key}`, value: decodeURIComponent(rest.join("=")) }));

        const tokenCandidates = () => [
          ...storageCandidates(false),
          { source: "header.x-auth-token", value: headerToken },
          ...cookieCandidates(),
          ...storageCandidates(true),
        ];

        const checkAndSendToken = () => {
          if (tokenSent) return true;
          const found = IkgLoginGuard.pickDeelToken(tokenCandidates(), Date.now());
          if (!found) return false;
          tokenSent = true;
          GM_setValue("IKG_DEEL_TOKEN", found.value);
          GM_setValue("IKG_DEEL_LOGIN_CLICKS", []);
          sessionStorage.removeItem(DEEL_AUTOCLICKED_KEY);
          if (deelObserver) deelObserver.disconnect();
          IkgLog.info(`✅ FRESH Deel Token secured from ${found.source}. Handing back to Attendance App...`);
          setTimeout(() => window.close(), 500);
          return true;
        };

        const captureAuthHeader = (name, value) => {
          if (tokenSent || String(name).toLowerCase() !== "x-auth-token" || !value) return;
          headerToken = String(value);
          checkAndSendToken();
        };

        try {
          const xhrProto = pageWin.XMLHttpRequest.prototype;
          const originalSetHeader = xhrProto.setRequestHeader;
          xhrProto.setRequestHeader = function (name, value) {
            captureAuthHeader(name, value);
            return originalSetHeader.apply(this, arguments);
          };
          const originalFetch = pageWin.fetch;
          pageWin.fetch = function (input, init) {
            try {
              const headers = new Headers((init && init.headers) || (input && typeof input === "object" && input.headers) || undefined);
              captureAuthHeader("x-auth-token", headers.get("x-auth-token"));
            } catch (e) { /* unreadable headers */ }
            return originalFetch.apply(this, arguments);
          };
        } catch (e) {
          IkgLog.warn("Deel request header capture unavailable", e?.message);
        }

        const findLoginButton = () =>
          Array.from(document.querySelectorAll("button, a, span")).find(
            (el) => /IKG Google Workspace|Log in with IKG/.test(el.innerText || "") && el.offsetParent !== null,
          );

        const attemptDeelLogin = () => {
          if (tokenSent || !autopilotPrefs().deel || sessionStorage.getItem(DEEL_AUTOCLICKED_KEY) || IkgLoginGuard.isSsoCallbackUrl(location.href)) return;
          const loginBtn = findLoginButton();
          if (!loginBtn) {
            loginButtonSeenAt = 0;
            return;
          }
          if (!loginButtonSeenAt) {
            loginButtonSeenAt = Date.now();
            setTimeout(attemptDeelLogin, LOGIN_BUTTON_SETTLE_MS + 50);
            return;
          }
          if (Date.now() - loginButtonSeenAt < LOGIN_BUTTON_SETTLE_MS) return;

          const gate = IkgLoginGuard.allowAutoLogin(GM_getValue("IKG_DEEL_LOGIN_CLICKS", []), Date.now());
          if (!gate.allowed) {
            if (!pausedLogged) IkgLog.warn("⛔ Deel auto-login paused (looping) — log in manually");
            pausedLogged = true;
            return;
          }
          GM_setValue("IKG_DEEL_LOGIN_CLICKS", gate.history);
          sessionStorage.setItem(DEEL_AUTOCLICKED_KEY, String(Date.now()));
          GM_setValue("IKG_SSO_TRIGGERED", Date.now());
          IkgLog.info("Deel login button settled. Engaging Autopilot and waiting for Google...");
          loginBtn.click();
        };

        const logDeelDiagnostics = () => {
          const sources = tokenCandidates().filter((c) => c.value).map((c) => c.source);
          IkgLog.info("Deel autopilot status", {
            path: location.pathname,
            ssoCallback: IkgLoginGuard.isSsoCallbackUrl(location.href),
            autoClickedThisTab: !!sessionStorage.getItem(DEEL_AUTOCLICKED_KEY),
            autoSignIn: autopilotPrefs().deel,
            recentAutoClicks: (GM_getValue("IKG_DEEL_LOGIN_CLICKS", []) || []).length,
            tokenSources: sources,
          });
        };

        const startDeelAutopilot = () => {
          if (checkAndSendToken()) return;
          setTimeout(logDeelDiagnostics, 3000);
          deelObserver = new MutationObserver(() => {
            if (!checkAndSendToken()) attemptDeelLogin();
          });
          deelObserver.observe(document.body, { childList: true, subtree: true });
          attemptDeelLogin();
        };

        if (document.body) startDeelAutopilot();
        else document.addEventListener("DOMContentLoaded", startDeelAutopilot);

        window.addEventListener("storage", () => checkAndSendToken());

        return; // CRITICAL: Stop the rest of the Attendance script from rendering on Deel
      }

      // ==========================================
      // 1.6 GAS TOKEN SNATCHER (Runs on script.google.com)
      // ==========================================
      if (location.hostname === "script.google.com") {
        IkgLog.info("GAS Domain Detected. Hunting for Auth Token...");

        const injectScript = document.createElement("script");
        injectScript.textContent = `
            (function() {
                // 1. Intercept Fetch (Google uses fetch for this callback)
                const originalFetch = window.fetch;
                window.fetch = async function(...args) {
                    try {
                        let url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
                        if (url && url.includes('callback') && url.includes('token=')) {
                            const urlObj = new URL(url.startsWith('http') ? url : window.location.origin + url);
                            const gasToken = urlObj.searchParams.get('token');
                            const callbackUrl = url.split('?')[0];
                            if (gasToken) {
                                window.postMessage({ type: 'IKG_GAS_FOUND', token: gasToken, callbackUrl: callbackUrl }, '*');
                            }
                        }
                    } catch(e) {}
                    return originalFetch.apply(this, args);
                };

                // 2. Intercept XHR (Fallback)
                const originalOpen = XMLHttpRequest.prototype.open;
                XMLHttpRequest.prototype.open = function(method, url, ...rest) {
                    if (typeof url === 'string' && url.includes('callback') && url.includes('token=')) {
                        try {
                            const urlObj = new URL(url.startsWith('http') ? url : window.location.origin + url);
                            const gasToken = urlObj.searchParams.get('token');
                            const callbackUrl = url.split('?')[0];
                            if (gasToken) {
                                window.postMessage({ type: 'IKG_GAS_FOUND', token: gasToken, callbackUrl: callbackUrl }, '*');
                            }
                        } catch(e) {}
                    }
                    return originalOpen.call(this, method, url, ...rest);
                };
            })();
        `;
        document.documentElement.appendChild(injectScript);
        injectScript.remove();

        window.addEventListener("message", (e) => {
            if (e.data && e.data.type === 'IKG_GAS_FOUND') {
                IkgLog.info("✅ FRESH GAS Token secured. Handing back to Attendance App...");
                GM_setValue("IKG_GAS_DATA", JSON.stringify({ token: e.data.token, callbackUrl: e.data.callbackUrl, exp: Date.now() + 3000000 }));
                // Close the background tab automatically
                setTimeout(() => window.close(), 500);
            }
        });
        return; // CRITICAL: Stop the rest of the attendance script from running on the Google script page
      }

      // ==========================================
      // ==========================================
      // 1.8 LIGHTWEIGHT BACKGROUND WATCHDOG
      // ==========================================
      let authToken = null;
      let autopilotEnabled = true;

      const ATT_LOGIN_CLICKS_KEY = "IKG_ATT_LOGIN_CLICKS";
      let attLoginPausedLogged = false;
      const tryAttendanceAutoLogin = (loginBtn) => {
        if (!autopilotPrefs().attendance) return false;
        const gate = IkgLoginGuard.allowAutoLogin(GM_getValue(ATT_LOGIN_CLICKS_KEY, []), Date.now());
        if (!gate.allowed) {
          if (!attLoginPausedLogged) IkgLog.warn("⛔ Attendance auto sign-in paused (looping) — sign in manually");
          attLoginPausedLogged = true;
          return false;
        }
        GM_setValue(ATT_LOGIN_CLICKS_KEY, gate.history);
        GM_setValue("IKG_SSO_TRIGGERED", Date.now());
        loginBtn.click();
        return true;
      };

      const findAppLoginButton = () =>
        Array.from(document.querySelectorAll("button")).find((b) => (b.innerText || "").toUpperCase().includes("SIGN IN WITH GOOGLE"));
      const showManualSignIn = () => {
        const statusEl = document.getElementById("ikg-header-status");
        if (statusEl && !statusEl.querySelector("[data-ikg-signin]")) {
          statusEl.innerHTML = `🔒 Signed out — <button type="button" data-ikg-signin style="all:unset; cursor:pointer; text-decoration:underline;">Sign in</button>`;
          statusEl.style.color = "var(--warn)";
        }
      };
      document.addEventListener("click", (e) => {
        if (!e.target.closest || !e.target.closest("[data-ikg-signin]")) return;
        findAppLoginButton()?.click();
      });

      // Bypasses browser tab-sleeping to check if session died
      const watchdogBlob = new Blob(
        [
          `
            setInterval(() => postMessage('tick'), 10000);
        `,
        ],
        { type: "application/javascript" },
      );
      const watchdog = new Worker(URL.createObjectURL(watchdogBlob));

      watchdog.onmessage = () => {
        const buttons = Array.from(document.querySelectorAll("button"));
        const loginBtn = buttons.find((b) =>
          (b.innerText || "").toUpperCase().includes("SIGN IN WITH GOOGLE"),
        );

        if (loginBtn && loginBtn.offsetParent !== null) {
          if (!autopilotEnabled)
            IkgLog.warn("Session death detected. Re-engaging autopilot.");
          autopilotEnabled = true;
          authToken = null;

          if (!tryAttendanceAutoLogin(loginBtn)) showManualSignIn();
        }
      };

      // ==========================================
      // 2. DYNAMIC DEPENDENCIES
      // ==========================================
      const triggerConfetti = () => {
        IkgLog.info("Triggering Goal Met Confetti!");
        if (document.getElementById("ikg-confetti-script")) {
          const runScript = document.createElement("script");
          runScript.textContent = `if(typeof confetti === 'function') confetti({ particleCount: 150, spread: 80, origin: { y: 0.6 }, zIndex: 100000 });`;
          document.body.appendChild(runScript);
          setTimeout(() => runScript.remove(), 1000);
          return;
        }
        const script = document.createElement("script");
        script.id = "ikg-confetti-script";
        script.src =
          "https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js";
        script.onload = () => {
          const runScript = document.createElement("script");
          runScript.textContent = `if(typeof confetti === 'function') confetti({ particleCount: 150, spread: 80, origin: { y: 0.6 }, zIndex: 100000 });`;
          document.body.appendChild(runScript);
          setTimeout(() => runScript.remove(), 1000);
        };
        document.head.appendChild(script);
      };

      // ==========================================
      // 3. UPDATED AUDIO & VISUAL ENGINE
      // ==========================================
      const APP_VER = "V9";
      const DEFAULT_GIF_URL =
        "https://gist.github.com/ikigai-jonas-n/7b0a0efcec645ab87ab73c0b3b038d0e/raw/dd23f7a3baa0c680e1b4e92abd18cbb6bf5c3397/bubu-dudu-sseeyall.gif";

      const DEFAULT_SOUND = "pro_wendy";
      const PRO_TRACKS = [
        {
          id: "pro_wendy",
          name: "Wendy Wander - 我想和你一起",
          url: "https://gist.githubusercontent.com/ikigai-jonas-n/7b0a0efcec645ab87ab73c0b3b038d0e/raw/838faee3dd060030afe5754f459a79175cf9a7c4/Wendy%20Wander%20-%20%E6%88%91%E6%83%B3%E5%92%8C%E4%BD%A0%E4%B8%80%E8%B5%B7%20(alarm).m4a",
          ver: "1.2",
        },
        {
          id: "pro_fkj",
          name: "FKJ - Just Piano",
          url: "https://gist.github.com/ikigai-jonas-n/7b0a0efcec645ab87ab73c0b3b038d0e/raw/a050f5fbccdec4c213d0f6f0fa9551777e673a38/FKJ%2520-%2520Just%2520Piano%2520(In%2520partnership%2520with%2520Calm).m4a",
          ver: "1.1",
        },
        {
          id: "pro_misch",
          name: "Tom Misch - It Runs Through Me",
          url: "https://gist.github.com/ikigai-jonas-n/7b0a0efcec645ab87ab73c0b3b038d0e/raw/acbaabc5cc49f1f812b863d270b432113c71f92c/Tom%2520Misch%2520-%2520It%2520Runs%2520Through%2520Me.m4a",
          ver: "1.0",
        },
      ];

      const IKG_DB = {
        dbName: "IKG_Audio_DB",
        init: function () {
          return new Promise((resolve, reject) => {
            const req = indexedDB.open(this.dbName, 1);
            req.onupgradeneeded = (e) => {
              e.target.result.createObjectStore("files");
            };
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror = (e) => reject(e);
          });
        },
        save: async function (key, data) {
          const db = await this.init();
          return new Promise((resolve, reject) => {
            const tx = db.transaction("files", "readwrite");
            tx.objectStore("files").put(data, key);
            tx.oncomplete = resolve;
            tx.onerror = reject;
          });
        },
        get: async function (key) {
          const db = await this.init();
          return new Promise((resolve, reject) => {
            const tx = db.transaction("files", "readonly");
            const req = tx.objectStore("files").get(key);
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror = reject;
          });
        },
        ensureAssets: async function () {
          for (const track of PRO_TRACKS) {
            const cachedVer = await this.get(`ver_${track.id}`);
            const cachedAudio = await this.get(`data_${track.id}`);
            if (cachedAudio && cachedVer === track.ver) continue;
            this.downloadAsset(
              track.url,
              `data_${track.id}`,
              `ver_${track.id}`,
              track.ver,
              track.name,
            );
          }
        },

        downloadAsset: function (url, dataKey, verKey, verVal, name) {
          IkgLog.info(`📥 Downloading Asset: ${name}...`);
          gmRequest("asset", name, {
            method: "GET",
            url: url,
            responseType: "blob",
            onload: (res) => {
              if (res.status !== 200) {
                IkgLog.warn(`Alarm sound ${name} download failed (HTTP ${res.status}); it will stream from the web when the alarm rings`);
                return;
              }
              const reader = new FileReader();
              reader.onloadend = async () => {
                await this.save(dataKey, reader.result);
                await this.save(verKey, verVal);
                IkgLog.info(`✅ ${name} cached.`);
              };
              reader.readAsDataURL(res.response);
            },
          });
        },
      };

      IKG_DB.ensureAssets();

      const SETTINGS_KEY = `IKG_APP_SETTINGS_${APP_VER}`;

      if (
        !localStorage.getItem(SETTINGS_KEY) &&
        localStorage.getItem("IKG_APP_SETTINGS_V5")
      ) {
        localStorage.setItem(
          SETTINGS_KEY,
          localStorage.getItem("IKG_APP_SETTINGS_V5"),
        );
        localStorage.removeItem("IKG_APP_SETTINGS_V5");
      }

      const OVERRIDES_KEY = `IKG_MANUAL_OVERRIDES_${APP_VER}`;

      const getSettings = () => {
        const def = {
          soundType: DEFAULT_SOUND,
          mp3Name: "",
          snoozeMins: 5,
          useFlexDef: true,
          triggers: [-0.5, 0],
          triggerUnit: "m",
          snoozeUnit: "m",
          showSeconds: true,
          autoSetAlarm: true,
          manualShift: "auto",
          alarmImgType: "default",
          alarmImgName: "",
          pulseSpeed: 4.0,
          volume: 0.8,
          useManualOverrides: true,
          includeWfhInHours: true, // 🎯 DEFAULT: ON
          syncDays: 7,
        };
        try {
          return { ...def, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)) };
        } catch (e) {
          return def;
        }
      };

      let currentAnalyticsView = "CHART";

      const AudioEngine = {
        ctx: null,
        audioEl: null,
        activeOscillators: [],
        isPlaying: false,
        timeoutId: null,
        initCtx: function () {
          if (!this.ctx)
            this.ctx = new (window.AudioContext || window.webkitAudioContext)();
          if (this.ctx.state === "suspended") this.ctx.resume();
        },
        playTone: function (freq, type, startTime, duration, baseVol = 0.5) {
          const settings = getSettings();
          const vol =
            baseVol * (settings.volume !== undefined ? settings.volume : 0.8);
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = type;
          osc.frequency.value = freq;
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          gain.gain.setValueAtTime(0, startTime);
          gain.gain.linearRampToValueAtTime(vol, startTime + 0.05);
          gain.gain.setValueAtTime(vol, startTime + duration - 0.1);
          gain.gain.linearRampToValueAtTime(0, startTime + duration);
          osc.start(startTime);
          osc.stop(startTime + duration);
          this.activeOscillators.push(osc);
        },
        playId: 0,
        play: async function (overrideType = null) {
          this.stop();
          const playId = ++this.playId;
          this.isPlaying = true;
          const settings = getSettings();
          const typeToPlay = overrideType || settings.soundType;

          if (typeToPlay.startsWith("pro_") || typeToPlay === "custom") {
            const key =
              typeToPlay === "custom" ? "custom_alarm_mp3" : `data_${typeToPlay}`;
            const cached = await IKG_DB.get(key);
            if (playId !== this.playId || !this.isPlaying) return;
            const mp3Data = cached || PRO_TRACKS.find((t) => t.id === typeToPlay)?.url;

            if (mp3Data) {
              if (!cached) IkgLog.warn(`Alarm sound "${typeToPlay}" not cached yet; streaming it from the web`);
              this.audioEl = new Audio(mp3Data);
              this.audioEl.volume =
                settings.volume !== undefined ? settings.volume : 0.8;
              this.audioEl.loop = true;
              this.audioEl.play().catch((e) => {
                if (playId !== this.playId || !this.isPlaying) return;
                IkgLog.warn(`Alarm sound "${typeToPlay}" blocked by the browser (${e?.name || e}); playing the built-in chime instead`);
                this.playSynthesis("chime");
              });
            } else {
              IkgLog.warn(`Alarm sound "${typeToPlay}" not found in storage; playing the built-in chime instead`);
              this.playSynthesis("chime");
            }
          } else {
            this.playSynthesis(typeToPlay);
          }
        },
        playSynthesis: function (type) {
          this.initCtx();
          const loop = () => {
            if (!this.isPlaying) return;
            let t = this.ctx.currentTime;
            let loopLength = 1.0;
            if (type === "chime") {
              [523.25, 659.25, 783.99, 1046.5].forEach((f, i) =>
                this.playTone(f, "sine", t + i * 0.12, 0.3, 0.4),
              );
              loopLength = 1.5;
            } else if (type === "gentle") {
              this.playTone(440, "triangle", t, 0.8, 0.2);
              this.playTone(554.37, "sine", t + 0.1, 0.8, 0.2);
              this.playTone(659.25, "sine", t + 0.2, 0.8, 0.2);
              loopLength = 2.5;
            } else {
              this.playTone(800, "square", t, 0.15, 0.3);
              this.playTone(800, "square", t + 0.25, 0.15, 0.3);
              loopLength = 1.0;
            }
            this.timeoutId = setTimeout(loop, loopLength * 1000);
          };
          loop();
        },
        stop: function () {
          this.isPlaying = false;
          this.playId++;
          if (this.timeoutId) clearTimeout(this.timeoutId);
          this.activeOscillators.forEach((o) => {
            try {
              o.stop();
            } catch (e) {}
          });
          this.activeOscillators = [];
          if (this.audioEl) {
            this.audioEl.pause();
            this.audioEl.currentTime = 0;
            this.audioEl = null;
          }
        },
      };

      window.ikgAlarmTimeouts = window.ikgAlarmTimeouts || [];
      window.ikgScheduledTargetMs = window.ikgScheduledTargetMs || null;
      window.ikgTestAlarmTimeout = window.ikgTestAlarmTimeout || null;

      // 🎯 ENHANCED STATUS BADGE RENDERER
    const updateHeaderStatus = (msg, colorVar = "var(--text-muted)") => {
      const statusEl = document.getElementById("ikg-header-status");
      if (statusEl) {
        statusEl.innerHTML = msg;
        statusEl.title = statusEl.textContent;
        statusEl.style.color = colorVar;
        if (colorVar === "var(--success)") {
          statusEl.style.borderColor = "var(--success)";
          statusEl.style.background = "var(--success-bg)";
        } else if (colorVar === "var(--primary)") {
          statusEl.style.borderColor = "var(--primary)";
          statusEl.style.background = "var(--primary-glow)";
        } else if (colorVar === "var(--warn)") {
          statusEl.style.borderColor = "var(--warn)";
          statusEl.style.background = "var(--warn-bg)";
        } else {
          statusEl.style.borderColor = "var(--border)";
          statusEl.style.background = "var(--bg-elevated)";
        }
      }
    };

      const AlarmSystem = {
        overlay: null,
        snoozeTimeout: null,
        currentIsTest: false,
        fire: async function (isTest = false) {
          if (this.overlay?.classList.contains("active")) {
            IkgLog.info("Alarm already ringing; ignoring a duplicate trigger.");
            return;
          }
          this.currentIsTest = isTest;
          const settings = getSettings();
          AudioEngine.play();
          if (!isTest) triggerConfetti();

          const unit = (settings.snoozeUnit || "m").toLowerCase();
          const snoozeTimeText =
            unit === "s" ? `${settings.snoozeMins}s` : `${settings.snoozeMins}m`;

          let imgSrc = DEFAULT_GIF_URL;
          if (settings.alarmImgType === "custom") {
            imgSrc =
              (await IKG_DB.get("custom_alarm_img")) ||
              "https://attendance.iki-utl.cc/favicon.png";
          }

          if (!this.overlay) {
            this.overlay = document.createElement("div");
            this.overlay.id = "ikg-ringing-overlay";
            document.body.appendChild(this.overlay);
            this.overlay.addEventListener(
              "click",
              (e) => {
                const target = e.target;
                if (target.id === "ikg-btn-stop") this.stop();
                if (target.id === "ikg-btn-snooze") this.snooze();
              },
              true,
            );
          }

          const pulseAnim =
            settings.pulseSpeed > 0
              ? `animation: ringPulse ${settings.pulseSpeed}s infinite;`
              : "animation: none;";

          this.overlay.innerHTML = `
                    <style>
                        #ikg-ringing-overlay .ringing-box { ${pulseAnim} }
                        .ringing-img { width: 120px; height: 120px; border-radius: 16px; margin-bottom: 16px; object-fit: cover; }
                    </style>
                    <div class="ringing-box">
                        <img src="${imgSrc}" class="ringing-img">
                        <div class="ringing-title">${isTest ? "Test Alarm" : "Time to Log Off!"}</div>
                        <div class="ringing-subtitle">${isTest ? "Audio & Visuals working." : "Target hours reached!"}</div>
                        <div class="ringing-actions">
                            <button id="ikg-btn-stop" class="ring-btn stop">🛑 Stop Alarm</button>
                            <button id="ikg-btn-snooze" class="ring-btn snooze">💤 Snooze (${snoozeTimeText})</button>
                        </div>
                    </div>`;
          this.overlay.classList.add("active");
        },
        stop: function () {
          IkgLog.info("Alarm Stopped by user.");
          AudioEngine.stop();
          if (this.overlay) this.overlay.classList.remove("active");
          if (this.snoozeTimeout) clearTimeout(this.snoozeTimeout);
          updateHeaderStatus("✅ Synced", "var(--success)");

          if (!this.currentIsTest) {
            const todayReal = new Date();
            const pad = (n) => String(n).padStart(2, "0");
            const todayStr = `${todayReal.getFullYear()}-${pad(todayReal.getMonth() + 1)}-${pad(todayReal.getDate())}`;
            localStorage.setItem(`IKG_ALARM_DISMISSED_${todayStr}`, "true");

            const btn = document.getElementById("ikg-btn-alarm");
            if (btn) {
              btn.innerText = `✅ Alarm Dismissed for Today`;
              btn.style.background = "transparent";
              btn.style.color = "var(--text-muted)";
              btn.style.borderColor = "var(--border)";
              btn.style.pointerEvents = "none";
              btn.removeAttribute("id");
            }
          }
        },
        snooze: function () {
          const settings = getSettings();
          const unit = (settings.snoozeUnit || "m").toLowerCase();
          const sMult = unit === "s" ? 1000 : 60000;
          const timeText =
            unit === "s" ? `${settings.snoozeMins}s` : `${settings.snoozeMins}m`;

          IkgLog.info(`Alarm Snoozed for ${timeText}.`);

          AudioEngine.stop();
          if (this.overlay) this.overlay.classList.remove("active");
          if (this.snoozeTimeout) clearTimeout(this.snoozeTimeout);

          this.snoozeTimeout = setTimeout(() => {
            this.fire(this.currentIsTest);
          }, settings.snoozeMins * sMult);

          const btn = document.getElementById("ikg-btn-alarm");
          if (btn) btn.innerText = `💤 Snoozing (${timeText})...`;
          updateHeaderStatus(`💤 Snoozing (${timeText})...`, "var(--warn)");
        },
      };

      const cancelAlarms = () => {
        window.ikgAlarmTimeouts.forEach(clearTimeout);
        window.ikgAlarmTimeouts = [];
        window.ikgScheduledTargetMs = null;

        if (window.ikgTestAlarmTimeout) {
          clearInterval(window.ikgTestAlarmTimeout);
          window.ikgTestAlarmTimeout = null;
          const testBtn = document.getElementById("ikg-btn-test-alarm");
          if (testBtn) {
            testBtn.innerText = "🧪 Run Test";
            testBtn.style.pointerEvents = "auto";
            testBtn.style.opacity = "1";
          }
        }

        sessionStorage.removeItem("IKG_ALARM_TARGET");
        IkgLog.info("Scheduled alarms canceled by user.");

        const setBtn = document.getElementById("ikg-btn-alarm");
        const activeView = document.getElementById("ikg-alarm-active-view");

        if (setBtn && activeView) {
          activeView.style.display = "none";
          setBtn.style.display = "block";
        }

        updateHeaderStatus("🔕 Alarms Cleared", "var(--text-muted)");
      };

      const ALARM_CLAIM_SETTLE_MS = 150;
      const claimAlarmTrigger = (todayStr, triggerKey) =>
        new Promise((resolve) => {
          const storeKey = `IKG_ALARM_CLAIMS_${todayStr}`;
          const read = () => {
            try { return JSON.parse(localStorage.getItem(storeKey) || "{}"); } catch (e) { return {}; }
          };
          if (read()[triggerKey]) return resolve(false);
          const token = `${Date.now()}-${Math.random()}`;
          localStorage.setItem(storeKey, JSON.stringify({ ...read(), [triggerKey]: token }));
          setTimeout(() => resolve(read()[triggerKey] === token), ALARM_CLAIM_SETTLE_MS);
        });

      const scheduleAlarms = (endTimeMs, silent = false) => {
        const todayReal = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const todayStr = `${todayReal.getFullYear()}-${pad(todayReal.getMonth() + 1)}-${pad(todayReal.getDate())}`;

        if (localStorage.getItem(`IKG_ALARM_DISMISSED_${todayStr}`) === "true") {
          if (!silent)
            IkgLog.info("Alarm already dismissed for today. Skipping schedule.");
          return;
        }

        window.ikgAlarmTimeouts.forEach(clearTimeout);
        window.ikgAlarmTimeouts = [];
        window.ikgScheduledTargetMs = endTimeMs;
        sessionStorage.setItem("IKG_ALARM_TARGET", endTimeMs.toString());

        const settings = getSettings();
        if (!silent)
          IkgLog.info("Scheduling alarms", {
            target: new Date(endTimeMs).toLocaleTimeString(),
            triggers: settings.triggers,
          });
        if (Notification.permission !== "granted") Notification.requestPermission();

        const now = Date.now();
        const tMult = settings.triggerUnit === "s" ? 1000 : 60000;

        [...new Set(settings.triggers)].forEach((val) => {
          const triggerTimeMs = endTimeMs + val * tMult;
          const triggerDelay = triggerTimeMs - now;

          if (triggerDelay > 0) {
            const tid = setTimeout(async () => {
              const action = IkgWorkRules.alarmTriggerAction({ triggerTimeMs, nowMs: Date.now(), val });
              if (action === "skip") {
                IkgLog.warn(`Alarm trigger ${val} skipped: fired ${Math.round((Date.now() - triggerTimeMs) / 1000)}s late (computer asleep?)`);
                return;
              }
              if (localStorage.getItem(`IKG_ALARM_DISMISSED_${todayStr}`) === "true") return;
              if (!(await claimAlarmTrigger(todayStr, `${endTimeMs}|${val}`))) {
                IkgLog.info(`Alarm trigger ${val} handled by another Attendance tab.`);
                return;
              }
              if (action === "ring") {
                AlarmSystem.fire(false);
              } else if (Notification.permission === "granted") {
                const absVal = Math.abs(val);

                const timeText =
                  settings.triggerUnit === "s"
                    ? `${absVal} second(s)`
                    : absVal < 1
                      ? `${Math.round(absVal * 60)} seconds`
                      : `${absVal} minute(s)`;

                let bodyText =
                  val < 0
                    ? `Your shift ends in ${timeText}.`
                    : `You are overworking! Shift ended ${timeText} ago.`;

                new Notification("⏰ Shift Update", {
                  body: bodyText,
                  icon: "https://attendance.iki-utl.cc/favicon.png",
                  tag: `ikg-shift-${endTimeMs}`,
                });
              }
            }, triggerDelay);
            window.ikgAlarmTimeouts.push(tid);
          }
        });

        const setBtn = document.getElementById("ikg-btn-alarm");
        const activeView = document.getElementById("ikg-alarm-active-view");
        const statusText = document.getElementById("ikg-alarm-status-text");

        if (setBtn && activeView && statusText) {
          setBtn.style.display = "none";
          statusText.innerText = `✅ Scheduled (${formatTime(endTimeMs)})`;
          statusText.style.color = "var(--success)";
          activeView.style.background = "var(--success-bg)";
          activeView.style.borderColor = "rgba(16, 185, 129, 0.3)";
          activeView.style.display = "flex";
        }
        if (!silent)
          updateHeaderStatus(
            `✅ Scheduled! (Rings at ${formatTime(endTimeMs)})`,
            "var(--success)",
          );
      };

      const executeTestAlarm = (seconds, btnElement) => {
        const originalText = btnElement.innerText;
        btnElement.style.pointerEvents = "none";
        btnElement.style.opacity = "0.7";

        let timeLeft = seconds;

        const setBtn = document.getElementById("ikg-btn-alarm");
        const activeView = document.getElementById("ikg-alarm-active-view");
        const statusText = document.getElementById("ikg-alarm-status-text");

        if (setBtn && activeView) {
          setBtn.style.display = "none";
          activeView.style.display = "flex";
        }

        const updateTick = () => {
          btnElement.innerText = `⏳ Ringing in ${timeLeft}s...`;
          updateHeaderStatus(`⏳ Test Alarm in ${timeLeft}s...`, "var(--warn)");

          if (activeView && statusText) {
            statusText.innerText = `🧪 Test Ringing in ${timeLeft}s...`;
            statusText.style.color = "var(--warn)";
            activeView.style.background = "var(--warn-bg)";
            activeView.style.borderColor = "rgba(245, 158, 11, 0.3)";
          }
        };

        updateTick();

        if (window.ikgTestAlarmTimeout) clearInterval(window.ikgTestAlarmTimeout);

        window.ikgTestAlarmTimeout = setInterval(() => {
          timeLeft--;
          if (timeLeft > 0) {
            updateTick();
          } else {
            clearInterval(window.ikgTestAlarmTimeout);
            window.ikgTestAlarmTimeout = null;
            AlarmSystem.fire(true);
            btnElement.innerText = originalText;
            btnElement.style.pointerEvents = "auto";
            btnElement.style.opacity = "1";
            updateHeaderStatus("⏰ Test Alarm Ringing!", "var(--warn)");

            if (setBtn && activeView && window.ikgAlarmTimeouts.length === 0) {
              activeView.style.display = "none";
              setBtn.style.display = "block";
            }
          }
        }, 1000);
      };

      const downloadMacAlarmICS = (endTimeMs) => {
        const d = new Date(endTimeMs);
        const pad = (n) => String(n).padStart(2, "0");
        const formatICSDate = (date) =>
          `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;

        const startStr = formatICSDate(d);
        const endStr = formatICSDate(new Date(endTimeMs + 15 * 60000));

        const icsData = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Attendance Pro OS Alarm//EN",
          "BEGIN:VEVENT",
          `UID:shift-${Date.now()}@ikg`,
          `DTSTAMP:${formatICSDate(new Date())}`,
          `DTSTART:${startStr}`,
          `DTEND:${endStr}`,
          "SUMMARY:⏰ Goal Out Reached!",
          "DESCRIPTION:Your shift is over. Time to disconnect.",
          "BEGIN:VALARM",
          "TRIGGER:-PT0M",
          "ACTION:DISPLAY",
          "DESCRIPTION:Shift Goal Reached!",
          "END:VALARM",
          "BEGIN:VALARM",
          "TRIGGER:-PT0M",
          "ACTION:AUDIO",
          "VALUE:URI",
          "ALARM:Basso",
          "END:VALARM",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n");

        const blob = new Blob([icsData], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "Goal_Out_Alarm.ics";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      };

      document.addEventListener(
        "click",
        (e) => {
          const target = e.target.closest ? e.target : e.target.parentElement;
          if (!target || !target.closest) return;

          const alarmBtn = target.closest("#ikg-btn-alarm");
          if (alarmBtn) {
            e.preventDefault();
            e.stopPropagation();
            const endMs = parseInt(alarmBtn.getAttribute("data-endms"), 10);
            if (!isNaN(endMs)) scheduleAlarms(endMs);
          }

          const macAlarmBtn = target.closest("#ikg-btn-mac-alarm");
          if (macAlarmBtn) {
            e.preventDefault();
            e.stopPropagation();
            const endMs = parseInt(macAlarmBtn.getAttribute("data-endms"), 10);
            if (!isNaN(endMs)) {
              downloadMacAlarmICS(endMs);
              const originalText = macAlarmBtn.innerText;
              macAlarmBtn.innerText = "✅ .ics Downloaded!";
              setTimeout(() => (macAlarmBtn.innerText = originalText), 3000);
            }
          }

          const testBtn = target.closest("#ikg-btn-test-alarm");
          if (testBtn) {
            e.preventDefault();
            e.stopPropagation();
            const secInput = document.getElementById("ikg-test-sec");
            const secs = secInput ? parseInt(secInput.value, 10) : 5;
            executeTestAlarm(secs, testBtn);
          }

          const cancelAlarmBtn = target.closest("#ikg-btn-cancel-alarm");
          if (cancelAlarmBtn) {
            e.preventDefault();
            e.stopPropagation();
            cancelAlarms();
          }
        },
        true,
      );

      // ==========================================
      // 4. CORE LOGIC & STATE
      // ==========================================
      let isFetchingData = false;
      const ATTENDANCE_API_WINDOW_DAYS = 90;
      const API_BASE = "https://9a2igbhvdb.execute-api.us-west-2.amazonaws.com";
      const CACHE_KEY = `IKG_ATTENDANCE_CACHE_${APP_VER}`;
      const DAY_NOTES_KEY = `IKG_DAY_NOTES_${APP_VER}`;
      const AGG_CACHE_KEY = `IKG_AGGREGATE_CACHE_${APP_VER}`;
      const SYNC_FLAG_KEY = `IKG_FULL_SYNC_DONE_${APP_VER}`;
      const STATS_STATE_KEY = `IKG_STATS_STATE_${APP_VER}`;
      const AUDIT_STATE_KEY = `IKG_AUDIT_STATE_${APP_VER}`;
      const DEEL_BALANCES_KEY = `IKG_DEEL_BALANCES_${APP_VER}`;
      const DEEL_PTO_LIST_KEY = `IKG_DEEL_PTO_LIST_${APP_VER}`;
      const DEEL_OVERTIME_LIST_KEY = `IKG_DEEL_OVERTIME_LIST_${APP_VER}`;

      const cleanUpAndMigrateStorage = () => {
        const pad = (n) => String(n).padStart(2, "0");
        const d = new Date();
        const todayStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const keysToRemove = [];

        const baseKeys = ["IKG_ATTENDANCE_CACHE", "IKG_DAY_NOTES", "IKG_AGGREGATE_CACHE", "IKG_FULL_SYNC_DONE", "IKG_STATS_STATE", "IKG_AUDIT_STATE", "IKG_DEEL_BALANCES", "IKG_DEEL_PTO_LIST", "IKG_DEEL_OVERTIME_LIST"];

        baseKeys.forEach((base) => {
          const newKey = `${base}_${APP_VER}`;
          if (!localStorage.getItem(newKey)) {
            let highestOldVal = null; let highestOldVer = -1;
            for (let i = 0; i < localStorage.length; i++) {
              const key = localStorage.key(i);
              const match = key.match(new RegExp(`^${base}_V(\\d+)$`));
              if (match) {
                const ver = parseInt(match[1], 10);
                if (ver > highestOldVer) { highestOldVer = ver; highestOldVal = localStorage.getItem(key); }
              }
            }
            if (highestOldVal === null && localStorage.getItem(base)) highestOldVal = localStorage.getItem(base);
            if (highestOldVal !== null) localStorage.setItem(newKey, highestOldVal);
          }
        });

        const dailyPattern = /^(IKG_ALARM_DISMISSED_|IKG_ALARM_CLAIMS_|IKG_AUTO_ALARM_|IKG_TODAY_FLEX_)(\d{4}-\d{2}-\d{2})$/;
        const versionPattern = /^IKG_.*_V(\d+)$/;
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          const dailyMatch = key.match(dailyPattern);
          if (dailyMatch) { if (dailyMatch[2] < todayStr) keysToRemove.push(key); continue; }
          const verMatch = key.match(versionPattern);
          if (verMatch && !key.endsWith(`_${APP_VER}`)) keysToRemove.push(key);
        }
        keysToRemove.forEach((k) => localStorage.removeItem(k));
      };
      cleanUpAndMigrateStorage();

      let globalTotalDays = 0, globalTotalHours = 0, globalFirstDate = "--";
      const today = new Date();
      let currentViewYear = today.getFullYear(), currentViewMonth = today.getMonth() + 1, activeTab = "cal";
      let currentStatsRange = "7D", currentAuditRange = "ALL", currentStatsMonth = "", currentAuditMonth = "";
      let statsRangeStart = null, statsRangeEnd = null, auditRangeStart = null, auditRangeEnd = null;

      try {
        const savedStats = JSON.parse(localStorage.getItem(STATS_STATE_KEY));
        if (savedStats) { currentStatsRange = savedStats.range || "7D"; currentStatsMonth = savedStats.month || ""; statsRangeStart = savedStats.start ? new Date(savedStats.start) : null; statsRangeEnd = savedStats.end ? new Date(savedStats.end) : null; }
        const savedAudit = JSON.parse(localStorage.getItem(AUDIT_STATE_KEY));
        if (savedAudit) { currentAuditRange = savedAudit.range || "ALL"; currentAuditMonth = savedAudit.month || ""; auditRangeStart = savedAudit.start ? new Date(savedAudit.start) : null; auditRangeEnd = savedAudit.end ? new Date(savedAudit.end) : null; }
      } catch (e) {}

      const safeFloat = (num) => Math.round((num + Number.EPSILON) * 1000000) / 1000000;
      const toYMD = (d) => { const pad = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

      // @@work-rules:start — pure time/grade rules (no DOM, no storage); tested by IKG-attendance.*.test.mjs
      const IkgWorkRules = (() => {
        const GROSS_SHIFT_HRS = 9;
        const FULL_PTO_HRS = 8;
        const HOURS_TOLERANCE = 0.25;
        const GRADE_THRESHOLDS = Object.freeze({ acceptable: 8.5, surplus: 9, overachiever: 10 });
        const DAY_MEAL = Object.freeze({ mealStart: 11.75, mealEnd: 13 });
        const NIGHT_MEAL = Object.freeze({ mealStart: 17.75, mealEnd: 19 });
        const NIGHT_SHIFT_FROM = 13;
        const SHIFT_LABELS = Object.freeze(["09:00 ~ 18:00", "09:30 ~ 18:30", "10:00 ~ 19:00", "13:00 ~ 22:00"]);
        const DEFAULT_SHIFT_LABEL = SHIFT_LABELS[0];

        const round = (n) => Math.round((n + Number.EPSILON) * 1e6) / 1e6;
        const hhmmToDec = (s) => {
          const [h, m] = String(s).trim().split(":").map(Number);
          return h + (m || 0) / 60;
        };

        const shiftFromLabel = (label, source = "manual") => {
          const [startStr, endStr] = String(label).split("~");
          if (endStr === undefined) return null;
          const start = hhmmToDec(startStr);
          const end = hhmmToDec(endStr);
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
          const meal = start >= NIGHT_SHIFT_FROM ? NIGHT_MEAL : DAY_MEAL;
          return Object.freeze({ label, start, end, ...meal, source });
        };

        const checkInBucket = (hourDec) => {
          if (hourDec < 9.5) return 0;
          if (hourDec < 10) return 1;
          if (hourDec < NIGHT_SHIFT_FROM) return 2;
          return 3;
        };

        const resolveShift = (checkInHours, manualShift) => {
          const manual = manualShift && manualShift !== "auto" ? shiftFromLabel(manualShift, "manual") : null;
          if (manual) return manual;
          const counts = SHIFT_LABELS.map(() => 0);
          checkInHours.forEach((h) => counts[checkInBucket(h)]++);
          const max = Math.max(...counts);
          if (max === 0) return shiftFromLabel(DEFAULT_SHIFT_LABEL, "default");
          return shiftFromLabel(SHIFT_LABELS[counts.indexOf(max)], "auto");
        };

        const mergeIntervals = (intervals) =>
          [...intervals]
            .sort((a, b) => a.start - b.start)
            .reduce((acc, iv) => {
              const last = acc[acc.length - 1];
              if (last && iv.start <= last.end) return [...acc.slice(0, -1), { start: last.start, end: Math.max(last.end, iv.end) }];
              return [...acc, { start: iv.start, end: iv.end }];
            }, []);

        const subtractIntervals = (intervals, cuts) =>
          cuts.reduce(
            (acc, cut) =>
              acc.flatMap((iv) => {
                if (cut.end <= iv.start || cut.start >= iv.end) return [iv];
                return [
                  ...(cut.start > iv.start ? [{ start: iv.start, end: cut.start }] : []),
                  ...(cut.end < iv.end ? [{ start: cut.end, end: iv.end }] : []),
                ];
              }),
            intervals,
          );

        const intersectLength = (intervals, cut) =>
          intervals.reduce((sum, iv) => sum + Math.max(0, Math.min(iv.end, cut.end) - Math.max(iv.start, cut.start)), 0);

        const workIntervalsOf = (shift) =>
          subtractIntervals([{ start: shift.start, end: shift.end }], [{ start: shift.mealStart, end: shift.mealEnd }]);

        const MERIDIEM_REWRITES = [
          [/上午|早上|凌晨/g, " am "],
          [/下午|晚上|中午|傍晚/g, " pm "],
          [/(?<![a-z])a\.m\.?/g, "am"],
          [/(?<![a-z])p\.m\.?/g, "pm"],
          [/(\d{1,2})\s*[點点]\s*半/g, "$1:30"],
          [/(\d{1,2})\s*[點点]\s*(\d{1,2})\s*分?/g, (_, h, m) => `${h}:${m.padStart(2, "0")}`],
          [/(\d{1,2})\s*[點点]/g, "$1:00"],
        ];
        const TIME_TOKEN = "(?:(am|pm)\\s*)?(\\d{1,2})(?:[:.](\\d{2})|(\\d{2}))?\\s*(am|pm)?";
        const RANGE_SEPARATOR = "\\s*(?:-|–|—|~|〜|to|→|>|至|到)\\s*";
        const RANGE_PATTERN = new RegExp(`(?<![\\d:./-])${TIME_TOKEN}${RANGE_SEPARATOR}${TIME_TOKEN}(?![\\d/:]|-\\d)`, "g");

        const toHour = (hStr, mStr, meridiem) => {
          const h = Number(hStr);
          const m = Number(mStr || 0);
          if (m > 59) return null;
          if (meridiem) return h >= 1 && h <= 12 ? (h % 12) + (meridiem === "pm" ? 12 : 0) + m / 60 : null;
          return h <= 24 ? h + m / 60 : null;
        };
        const isBareHour = (hStr) => !hStr.startsWith("0") && Number(hStr) >= 1 && Number(hStr) <= 12;

        const windowFromMatch = (g) => {
          const [, pre1, h1, m1a, m1b, suf1, pre2, h2, m2a, m2b, suf2] = g;
          const mer1 = pre1 || suf1;
          const mer2 = pre2 || suf2;
          let end = toHour(h2, m2a || m2b, mer2);
          let start = toHour(h1, m1a || m1b, mer1);
          if (!mer1 && mer2 === "pm") {
            const pmStart = toHour(h1, m1a || m1b, "pm");
            if (pmStart !== null && end !== null && pmStart < end) start = pmStart;
          }
          if (!mer2 && start !== null && end !== null && end <= start && end < NIGHT_SHIFT_FROM && end + 12 <= 24) end += 12;
          if (start === null || end === null || start < 0 || end > 24 || start >= end) return null;
          const ambiguous = !mer1 && !mer2 && isBareHour(h1) && isBareHour(h2);
          return Object.freeze({ start: round(start), end: round(end), ambiguous });
        };

        const parsePtoWindows = (text) => {
          if (!text || typeof text !== "string") return [];
          const normalized = MERIDIEM_REWRITES.reduce((s, [re, rep]) => s.replace(re, rep), text.normalize("NFKC").toLowerCase());
          return [...normalized.matchAll(RANGE_PATTERN)].map(windowFromMatch).filter(Boolean);
        };

        const disambiguateWindows = (windows, shift) => {
          const overlap = (w) => Math.max(0, Math.min(w.end, shift.end) - Math.max(w.start, shift.start));
          return (windows || []).map((w) => {
            if (!w.ambiguous || overlap(w) > 0) return w;
            const later = { ...w, start: w.start + 12, end: w.end + 12 };
            return later.end <= 24 && overlap(later) > 0 ? Object.freeze(later) : w;
          });
        };

        const isDeelHoursMismatch = (windows, workIntervals, shift, ptoHrs) => {
          if (!(ptoHrs > 0)) return false;
          const shiftSpan = [{ start: shift.start, end: shift.end }];
          const workHrs = windows.reduce((s, w) => s + intersectLength(workIntervals, w), 0);
          const rawHrs = windows.reduce((s, w) => s + intersectLength(shiftSpan, w), 0);
          return Math.abs(workHrs - ptoHrs) > HOURS_TOLERANCE && Math.abs(rawHrs - ptoHrs) > HOURS_TOLERANCE;
        };

        const computeDaySchedule = ({ eventWindows = [], ...input }) => {
          const base = computePtoSchedule(input);
          const cuts = mergeIntervals(eventWindows);
          if (!cuts.length || base.mode === "full") return Object.freeze({ ...base, eventCredit: 0 });
          const remaining = subtractIntervals(base.workIntervals, cuts);
          if (!remaining.length) {
            return Object.freeze({
              ...base, mode: "event-full", span: 0, ptoCredit: GROSS_SHIFT_HRS, eventCredit: round(base.span),
              earliestCheckin: null, earliestCheckout: null, workIntervals: [],
            });
          }
          const legacyPtoHrs = base.mode === "legacy" ? input.ptoHrs : 0;
          const earliestCheckin = remaining[0].start;
          const lastEnd = remaining[remaining.length - 1].end;
          const span = round(Math.max(0, lastEnd - earliestCheckin - legacyPtoHrs));
          const baseSpanWithoutLegacy = round(base.span + legacyPtoHrs);
          return Object.freeze({
            ...base,
            span,
            ptoCredit: round(GROSS_SHIFT_HRS - span),
            eventCredit: round(Math.max(0, baseSpanWithoutLegacy - (lastEnd - earliestCheckin))),
            earliestCheckin,
            earliestCheckout: round(Math.max(earliestCheckin, lastEnd - legacyPtoHrs)),
            workIntervals: remaining,
          });
        };

        const findBestPtoWindows = (windows, shift, ptoHrs) => {
          if (!windows || !windows.length || !(ptoHrs > 0)) return windows;

          // 1. For partial PTO (ptoHrs < FULL_PTO_HRS), exclude windows that span the entire shift
          let candidates = windows;
          if (ptoHrs < FULL_PTO_HRS) {
            const nonFull = windows.filter((w) => !(w.start <= shift.start && w.end >= shift.end));
            if (nonFull.length > 0) candidates = nonFull;
          }

          // 2. Check if the sum of all remaining candidates matches ptoHrs (e.g. 9-10 + 17-18 = 2h)
          const sumHrs = candidates.reduce((s, w) => s + (w.end - w.start), 0);
          if (Math.abs(sumHrs - ptoHrs) <= HOURS_TOLERANCE) return candidates;

          // 3. Otherwise, check if any single window matches ptoHrs within tolerance (e.g. 17:00-19:00 = 2h)
          const exact = candidates.filter((w) => Math.abs((w.end - w.start) - ptoHrs) <= HOURS_TOLERANCE);
          if (exact.length >= 1) return [exact[0]];

          return candidates;
        };

        const computePtoSchedule = ({ shift, ptoWindows = [], ptoHrs = 0, isFullPTO = false }) => {
          const workIntervals = workIntervalsOf(shift);
          const standard = {
            span: GROSS_SHIFT_HRS, ptoCredit: 0, earliestCheckin: shift.start, earliestCheckout: shift.end,
            workIntervals, windows: [], hoursMismatch: false,
          };
          const fullDay = { ...standard, span: 0, ptoCredit: GROSS_SHIFT_HRS, earliestCheckin: null, earliestCheckout: null, workIntervals: [] };

          if (isFullPTO || ptoHrs >= FULL_PTO_HRS) return Object.freeze({ ...fullDay, mode: "full" });

          const candidateWindows = findBestPtoWindows(ptoWindows, shift, ptoHrs);
          const windows = mergeIntervals(disambiguateWindows(candidateWindows, shift));
          if (!windows.length && ptoHrs > 0) {
            return Object.freeze({
              ...standard, mode: "legacy", span: round(GROSS_SHIFT_HRS - ptoHrs), ptoCredit: round(ptoHrs),
              earliestCheckout: round(shift.end - ptoHrs),
            });
          }
          if (!windows.length) return Object.freeze({ ...standard, mode: "standard" });

          const inShift = windows.filter((w) => w.end > shift.start && w.start < shift.end);
          if (!inShift.length) return Object.freeze({ ...standard, mode: "window-outside", windows, hoursMismatch: true });

          const hoursMismatch = isDeelHoursMismatch(inShift, workIntervals, shift, ptoHrs);
          const remaining = subtractIntervals(workIntervals, inShift);
          if (!remaining.length) {
            if (isFullPTO || ptoHrs >= FULL_PTO_HRS) {
              return Object.freeze({ ...fullDay, mode: "full", windows, hoursMismatch });
            }
            return Object.freeze({
              ...standard,
              mode: "legacy",
              span: round(GROSS_SHIFT_HRS - ptoHrs),
              ptoCredit: round(ptoHrs),
              earliestCheckout: round(shift.end - ptoHrs),
              windows,
              hoursMismatch: true,
            });
          }

          const earliestCheckin = remaining[0].start;
          const earliestCheckout = remaining[remaining.length - 1].end;
          const span = round(earliestCheckout - earliestCheckin);
          return Object.freeze({
            mode: "window", span, ptoCredit: round(GROSS_SHIFT_HRS - span),
            earliestCheckin, earliestCheckout, workIntervals: remaining, windows, hoursMismatch,
          });
        };

        const pad2 = (n) => String(n).padStart(2, "0");
        const GAS_PUNCH_KINDS = Object.freeze({ "clock in": "in", "clock out": "out" });
        const normalizeGasType = (type) => GAS_PUNCH_KINDS[String(type ?? "").trim().toLowerCase()] || null;
        const normalizeGasTime = (time) => {
          const m = String(time ?? "").trim().toLowerCase().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/);
          if (!m) return null;
          const [, hStr, mm, ss = "00", meridiem] = m;
          let h = Number(hStr);
          if (meridiem) {
            if (h < 1 || h > 12) return null;
            h = (h % 12) + (meridiem === "pm" ? 12 : 0);
          }
          if (h > 23 || Number(mm) > 59 || Number(ss) > 59) return null;
          return `${pad2(h)}:${mm}:${ss}`;
        };
        const normalizeGasDate = (date) => {
          const text = String(date ?? "").trim();
          if (/^\d{4}-\d{2}-\d{2}T.*Z$/.test(text)) {
            const d = new Date(text);
            return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
          }
          const m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
          return m ? `${m[1]}-${pad2(m[2])}-${pad2(m[3])}` : null;
        };
        const normalizeReviewStatus = (status) => {
          const s = String(status ?? "").trim().toLowerCase();
          if (s.startsWith("approv")) return "approved";
          if (/^(reject|declin|denied|cancel)/.test(s)) return "rejected";
          return "pending";
        };

        const parseGasEnvelope = (raw) => {
          const text = String(raw ?? "");
          const start = text.indexOf("[");
          if (start === -1) return null;
          try {
            const op = JSON.parse(text.slice(start)).find((item) => item[0] === "op.exec");
            return op && typeof op[1]?.[1] === "string" ? JSON.parse(op[1][1]) : null;
          } catch (e) {
            return null;
          }
        };

        const classifyGasPunches = (records, requests, dateStr) => {
          const forDate = (requests || []).filter((r) => normalizeGasDate(r.date) === dateStr);
          const unknownRequests = forDate.filter((r) => !normalizeGasType(r.type));
          const candidates = forDate
            .filter((r) => normalizeGasType(r.type))
            .map((r) => ({
              kind: normalizeGasType(r.type), time: normalizeGasTime(r.time),
              status: normalizeReviewStatus(r.reviewStatus), note: r.reviewNote || "",
            }));
          const punches = [
            ...new Map(
              (records || [])
                .map((r) => ({ kind: normalizeGasType(r.type), time: normalizeGasTime(r.time) }))
                .filter((p) => p.kind && p.time)
                .map((p) => [`${p.kind}|${p.time}`, p]),
            ).values(),
          ];
          const used = new Set();
          const take = (predicate) => {
            const i = candidates.findIndex((c, idx) => !used.has(idx) && predicate(c));
            if (i === -1) return null;
            used.add(i);
            return candidates[i];
          };
          const exact = punches.map((p) => take((c) => c.kind === p.kind && c.time === p.time));
          const matches = punches.map((p, i) => exact[i] || take((c) => c.kind === p.kind));
          return {
            punches: punches.map((p, i) =>
              Object.freeze(matches[i]
                ? { ...p, source: "correction", status: matches[i].status, note: matches[i].note, requestTime: matches[i].time }
                : { ...p, source: "wfh" }),
            ),
            unknownRequests,
          };
        };

        const resolvePunches = ({ officeIn = null, officeOut = null }, gasPunches) => {
          const punches = gasPunches || [];
          const counted = punches.filter((p) => !(p.source === "correction" && p.status === "rejected"));
          const office = (atMs) => (atMs == null ? [] : [{ atMs, source: "office" }]);
          const pick = (list, isBetter) => list.reduce((best, c) => (!best || isBetter(c.atMs, best.atMs) ? c : best), null);
          const inPunch = pick([...office(officeIn), ...counted.filter((p) => p.kind === "in")], (a, b) => a < b);
          const outPunch = pick([...office(officeOut), ...counted.filter((p) => p.kind === "out")], (a, b) => a > b);
          const sourceOf = (p) => (p ? Object.freeze({ source: p.source, status: p.status ?? null, note: p.note ?? "" }) : null);
          return Object.freeze({
            startMs: inPunch?.atMs ?? null,
            endMs: outPunch?.atMs ?? null,
            punchSources: Object.freeze({ in: sourceOf(inPunch), out: sourceOf(outPunch) }),
            isWFH: counted.some((p) => p.source === "wfh"),
            corrections: punches
              .filter((p) => p.source === "correction")
              .map(({ kind, time, status, note }) => Object.freeze({ kind, time, status, note })),
          });
        };

        const gradeDay = ({ effectiveHrs, baselineHrs, isToday, isYesterdayGrace }) => {
          if (baselineHrs === 0 && effectiveHrs === 0) return { label: "none" };
          if (isToday && effectiveHrs < baselineHrs) return { label: "today-active" };
          if (isYesterdayGrace && effectiveHrs < baselineHrs) return { label: "yesterday-grace" };
          if (effectiveHrs < GRADE_THRESHOLDS.acceptable) return { label: "deficit" };
          if (effectiveHrs < GRADE_THRESHOLDS.surplus) return { label: "acceptable" };
          if (effectiveHrs < GRADE_THRESHOLDS.overachiever) return { label: "surplus" };
          return { label: "overachiever" };
        };

        const isGoalMet = (effectiveHrs) => round(effectiveHrs) >= GROSS_SHIFT_HRS;

        const formatWindow = ({ start, end }) => {
          const fmt = (dec) => {
            const mins = Math.round(dec * 60);
            return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
          };
          return `${fmt(start)}–${fmt(end)}`;
        };

        const resolveShiftFromHistory = (checkInsNewestFirst, manualShift) =>
          resolveShift(checkInsNewestFirst.find((hours) => hours.length > 0) || [], manualShift);

        const EXPIRY_SOON_DAYS = 60;
        const EXPIRY_URGENT_DAYS = 14;
        const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

        const ymdOf = (s) => String(s || "").substring(0, 10);
        const utcOf = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10));
        const daysBetween = (fromYmd, toYmd) => Math.round((utcOf(toYmd) - utcOf(fromYmd)) / 864e5);
        const datesInRange = (fromYmd, toYmd) =>
          Array.from({ length: Math.max(0, daysBetween(fromYmd, toYmd) + 1) }, (_, i) => new Date(utcOf(fromYmd) + i * 864e5).toISOString().slice(0, 10));
        const shortPolicyName = (name) => String(name || "Leave").replace(/\s+-\s+[^-]+$/, "");
        const isHourUnit = (unit) => unit === "HOUR";
        const toDays = (amount, unit) => (isHourUnit(unit) ? amount / FULL_PTO_HRS : amount);
        const amountOf = (v) => {
          const n = parseFloat(v);
          return Number.isFinite(n) ? n : null;
        };

        const formatAmount = (n) => {
          const text = String(Math.round(Math.abs(n) * 10) / 10);
          return n < 0 ? `−${text}` : text;
        };
        const formatBalance = (amount, unit) => `${formatAmount(amount)} ${isHourUnit(unit) ? "h" : "d"}`;

        const pickCurrentPeriod = (rows, todayStr) => {
          const started = rows.filter((r) => ymdOf(r.trackingPeriod) <= todayStr);
          const current = started.find((r) => todayStr <= ymdOf(r.trackingPeriodEndDate));
          return current || started.sort((a, b) => ymdOf(b.trackingPeriod).localeCompare(ymdOf(a.trackingPeriod)))[0] || null;
        };

        const carryoverOf = (row, used = 0, expired = 0) => {
          const summaries = Array.isArray(row.carryoverSummary) ? row.carryoverSummary : [];
          const summaryEntries = summaries.flatMap((s) => s.carryovers || []);
          const rollovers = Array.isArray(row.rollovers) ? row.rollovers : [];
          const rolloverTotal = rollovers.reduce((sum, r) => sum + (amountOf(r.amount) ?? 0), 0);

          if (summaries.length > 0) {
            const total = summaries.reduce(
              (sum, s) =>
                sum +
                (amountOf(s?.totals?.totalCarryover) ??
                  (s.carryovers || []).reduce((cs, c) => cs + (amountOf(c.amount) ?? 0), 0)),
              0,
            );
            const sumUsed = summaries.reduce(
              (sum, s) =>
                sum +
                (amountOf(s?.totals?.totalUsed) ??
                  (s.carryovers || []).reduce((cs, c) => cs + (amountOf(c.used) ?? 0), 0)),
              0,
            );
            const sumExpired = summaries.reduce(
              (sum, s) =>
                sum +
                (amountOf(s?.totals?.totalExpired) ??
                  (s.carryovers || []).reduce((cs, c) => cs + (amountOf(c.expired) ?? 0), 0)),
              0,
            );
            const entryRemaining = summaryEntries.reduce((sum, c) => sum + Math.max(0, amountOf(c.remaining) ?? 0), 0);
            const totalsRemaining = summaries.reduce((sum, s) => sum + Math.max(0, amountOf(s?.totals?.totalRemaining) ?? 0), 0);
            const remaining = summaryEntries.length > 0 ? entryRemaining : totalsRemaining;
            const liveWithExp = summaryEntries.filter((c) => (amountOf(c.remaining) ?? 0) > 0 && c.expirationDate);
            const rolloverWithExp = rollovers.filter((r) => r.expirationDate && (amountOf(r.amount) ?? 0) > 0);
            const expiresOn =
              remaining > 0
                ? liveWithExp.map((c) => ymdOf(c.expirationDate)).sort()[0] ||
                  rolloverWithExp.map((r) => ymdOf(r.expirationDate)).sort()[0] ||
                  null
                : null;
            return {
              total: total || rolloverTotal,
              used: sumUsed,
              remaining,
              expired: sumExpired,
              expiresOn,
            };
          }

          // Fallback when carryover-summary hasn't been synced yet: Deel consumes carryover FIFO before new accrual
          const expiredRollover = (Array.isArray(row.expiredRollovers) ? row.expiredRollovers : []).reduce(
            (sum, r) => sum + (amountOf(r.amount) ?? 0),
            0,
          );
          if (rolloverTotal <= 0 && expiredRollover <= 0) {
            return { total: 0, used: 0, remaining: 0, expired: 0, expiresOn: null };
          }
          const estExpired = Math.min(rolloverTotal, expiredRollover || expired);
          const estUsed = Math.min(Math.max(0, rolloverTotal - estExpired), Math.max(0, used));
          const estRemaining = Math.max(0, rolloverTotal - estExpired - estUsed);
          const expiresOn =
            estRemaining > 0
              ? rollovers
                  .filter((r) => r.expirationDate && (amountOf(r.amount) ?? 0) > 0)
                  .map((r) => ymdOf(r.expirationDate))
                  .sort()[0] || null
              : null;
          return {
            total: rolloverTotal,
            used: estUsed,
            remaining: estRemaining,
            expired: estExpired,
            expiresOn,
          };
        };

        const pickCarryoverSyncTargets = (rows, todayStr) => {
          const visible = (rows || []).filter((r) => r?.Policy && !r.Policy.hideBalances);
          const byPolicy = visible.reduce((acc, r) => acc.set(r.Policy.id, [...(acc.get(r.Policy.id) || []), r]), new Map());
          return [...byPolicy.values()]
            .map((policyRows) => pickCurrentPeriod(policyRows, todayStr))
            .filter(
              (r) =>
                r &&
                (!Array.isArray(r.carryoverSummary) || r.carryoverSummary.length === 0) &&
                ((Array.isArray(r.rollovers) && r.rollovers.length > 0) ||
                  (Array.isArray(r.expiredRollovers) && r.expiredRollovers.length > 0) ||
                  (amountOf(r.allowance) ?? 0) > (amountOf(r.totalEntitlements) ?? 0) + (amountOf(r.balanceAdjusted) ?? 0)),
            );
        };

        const expiryCueOf = (available, daysLeft) => {
          if (available <= 0) return "none";
          if (daysLeft <= EXPIRY_URGENT_DAYS) return "urgent";
          if (daysLeft <= EXPIRY_SOON_DAYS) return "soon";
          return "none";
        };

        const summarizeRow = (row, todayStr) => {
          const available = amountOf(row.available);
          if (available === null) return null;
          const unit = row.Policy?.entitlementUnit || "BUSINESS_DAY";
          const total = amountOf(row.totalEntitlements) ?? 0;
          const adjusted = amountOf(row.balanceAdjusted) ?? 0;
          const used = amountOf(row.used) ?? 0;
          const expired = amountOf(row.expired) ?? 0;
          const periodEnd = ymdOf(row.trackingPeriodEndDate);
          const carry = carryoverOf(row, used, expired);
          const allowance = amountOf(row.allowance) ?? (total + carry.total + adjusted);
          const hasBar = allowance > 0;
          const expiresOn = carry.expiresOn && carry.expiresOn < periodEnd ? carry.expiresOn : periodEnd;
          const daysUntilExpiry = daysBetween(todayStr, expiresOn);
          return Object.freeze({
            policyId: row.Policy?.id ?? row.id,
            name: shortPolicyName(row.Policy?.name),
            fullName: row.Policy?.name || "",
            unit, available, used, total, adjusted, allowance, hasBar,
            usedPct: hasBar ? Math.min(1, Math.max(0, used / allowance)) : 0,
            requested: amountOf(row.requested) ?? 0,
            approved: amountOf(row.approved) ?? 0,
            expired,
            periodStart: ymdOf(row.trackingPeriod),
            periodEnd,
            daysEquivalent: isHourUnit(unit) ? available / FULL_PTO_HRS : null,
            isNegative: available < 0,
            isAccrual: (amountOf(row.accrualAmount) ?? 0) > 0 || !!row.isAwaitingAccrual,
            carryoverTotal: carry.total,
            carryoverUsed: carry.used,
            carryoverRemaining: carry.remaining,
            carryoverExpired: carry.expired,
            carryoverExpiresOn: carry.expiresOn,
            expiresOn,
            daysUntilExpiry,
            expiryCue: expiryCueOf(available, daysUntilExpiry),
          });
        };

        const balanceTier = (b) => (b.available > 0 ? 0 : b.available === 0 ? 1 : 2);

        const summarizeEntitlements = (payload, todayStr) => {
          const rows = (payload?.entitlements || []).filter((r) => r?.Policy && !r.Policy.hideBalances);
          const byPolicy = rows.reduce((acc, r) => acc.set(r.Policy.id, [...(acc.get(r.Policy.id) || []), r]), new Map());
          return [...byPolicy.values()]
            .map((policyRows) => pickCurrentPeriod(policyRows, todayStr))
            .filter(Boolean)
            .map((row) => summarizeRow(row, todayStr))
            .filter(Boolean)
            .sort((a, b) => balanceTier(a) - balanceTier(b) || toDays(b.available, b.unit) - toDays(a.available, a.unit));
        };

        const pickHeroBalance = (balances) => {
          const expiring = balances.filter((b) => b.expiryCue !== "none").sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry)[0];
          return expiring || balances.find((b) => /annual/i.test(b.name)) || balances.find((b) => b.available > 0) || null;
        };

        const PTO_STATUS = Object.freeze({ approved: "approved", used: "approved", requested: "pending", pending: "pending" });

        const monthDay = (ymd) => `${MONTHS[+ymd.slice(5, 7) - 1]} ${+ymd.slice(8, 10)}`;
        const rangeLabelOf = (first, last) => {
          if (first === last) return `${monthDay(first)} · ${WEEKDAYS[new Date(utcOf(first)).getUTCDay()]}`;
          if (first.slice(0, 7) === last.slice(0, 7)) return `${monthDay(first)}–${+last.slice(8, 10)}`;
          return `${monthDay(first)} – ${monthDay(last)}`;
        };

        const relativeLabelOf = (bucket, first, focusDates, todayStr) => {
          if (bucket === "ongoing") {
            if (focusDates.length <= 1) return "today";
            return `day ${Math.max(1, focusDates.filter((d) => d <= todayStr).length)} of ${focusDates.length}`;
          }
          const ahead = daysBetween(todayStr, first);
          if (ahead <= 0) return "";
          return ahead === 1 ? "tomorrow" : `in ${ahead} days`;
        };

        const windowLabelOf = (req, total) => {
          if (req.windows?.length) return req.windows.map(formatWindow).join(", ");
          if (isHourUnit(req.unit)) return "";
          return total < 1 ? "half day" : "full days";
        };

        const toPtoItem = (req, status, todayStr) => {
          const dates = [...(req.dates || [])].sort((a, b) => a.dateStr.localeCompare(b.dateStr));
          const first = ymdOf(req.startDate) || dates[0]?.dateStr;
          const last = ymdOf(req.endDate) || dates[dates.length - 1]?.dateStr || first;
          const charged = dates.filter((d) => d.hours > 0).map((d) => d.dateStr);
          const focusDates = dates.length ? charged : datesInRange(first, last);
          const total = amountOf(req.amount) ?? (isHourUnit(req.unit) ? dates.reduce((s, d) => s + d.hours, 0) : focusDates.length);
          const bucket = status === "pending" ? "pending" : last < todayStr ? "taken" : first > todayStr ? "upcoming" : "ongoing";
          return Object.freeze({
            id: req.id, bucket, status, isPending: status === "pending",
            type: shortPolicyName(req.type), fullType: req.type || "",
            unit: req.unit, total, first, last,
            year: +first.slice(0, 4),
            rangeLabel: rangeLabelOf(first, last),
            totalLabel: formatBalance(total, req.unit),
            windowLabel: windowLabelOf(req, total),
            relativeLabel: bucket === "taken" ? "" : relativeLabelOf(bucket, first, focusDates, todayStr),
            focusDates,
            continuesInto: [...new Set(focusDates.map((d) => d.slice(0, 7)))].filter((m) => m !== first.slice(0, 7)),
            description: req.description || "",
          });
        };

        const groupPtoRequests = (requests, todayStr) => {
          const items = (requests || [])
            .map((req) => ({ req, status: PTO_STATUS[String(req.status || "").toLowerCase()] }))
            .filter(({ req, status }) => status && (req.startDate || req.dates?.length))
            .map(({ req, status }) => toPtoItem(req, status, todayStr));
          const inBucket = (bucket, dir) => items.filter((i) => i.bucket === bucket).sort((a, b) => dir * a.first.localeCompare(b.first));
          return Object.freeze({
            ongoing: inBucket("ongoing", 1),
            upcoming: inBucket("upcoming", 1),
            pending: inBucket("pending", 1),
            taken: inBucket("taken", -1),
          });
        };

        const OT_STATUS = Object.freeze({
          approved: "approved",
          partially_approved: "partially_approved",
          pending: "pending",
          rejected: "rejected",
        });

        const toOvertimeItem = (summary, detail, todayStr) => {
          const rawStatus = String(detail?.status || summary?.status || "").toLowerCase();
          const status = OT_STATUS[rawStatus] || "pending";
          const rawDate = summary?.details?.day || summary?.details?.start || detail?.details?.requestDetails?.[0]?.shift?.day || "";
          const date = String(rawDate).slice(0, 10);
          const hours = Number(summary?.details?.totalWorkedHours ?? summary?.details?.previousShiftData?.totalWorkedHours ?? detail?.details?.requestDetails?.[0]?.shift?.totalWorkedHours ?? 0);
          const desc = String(summary?.details?.previousShiftData?.description || detail?.details?.requestDetails?.[0]?.shift?.description || summary?.detailsSummary || "").trim();
          const contractId = summary?.details?.previousShiftData?.contractId || detail?.details?.approvalDetails?.contract?.id || "";

          const stages = detail?.requestApprovers || [];
          let stageSummary = "";
          const approvedNames = [];
          const waitingNames = [];
          let approvedStages = 0;
          const totalStages = stages.length;

          stages.forEach((stage) => {
            const approvers = stage.approvers || [];
            const approvedList = approvers.filter((a) => a.status === "APPROVED");
            const waitingList = approvers.filter((a) => a.status === "PENDING" || a.status === "AWAITING");
            if (approvedList.length >= stage.numberOfRequiredApprovers) {
              approvedStages++;
              approvedList.forEach((a) => approvedNames.push(a.fullName || a.hrisProfile?.firstName || a.roleName || "Approver"));
            } else {
              (waitingList.length ? waitingList : approvers).forEach((a) => waitingNames.push(a.fullName || a.hrisProfile?.firstName || a.roleName || "Approver"));
            }
          });

          if (status === "approved") {
            stageSummary = approvedNames.length ? `Approved (${approvedNames.join(", ")})` : "Approved";
          } else if (totalStages > 0) {
            const waitingText = waitingNames.length ? `Waiting for ${waitingNames.join(", ")}` : "Waiting for approval";
            stageSummary = `${approvedStages}/${totalStages} Approved${approvedNames.length ? ` (${approvedNames.join(", ")})` : ""} · ${waitingText}`;
          } else {
            stageSummary = status === "rejected" ? "Rejected" : "Awaiting approval";
          }

          let bucket = "pending";
          if (status === "rejected") {
            bucket = "rejected";
          } else if (date === todayStr) {
            bucket = "ongoing";
          } else if (status === "approved") {
            bucket = "approved";
          }

          return Object.freeze({
            id: summary?.id || detail?.id,
            date,
            hours,
            description: desc,
            status,
            bucket,
            contractId,
            year: Number(date.slice(0, 4)) || new Date().getFullYear(),
            stageSummary,
            approvers: stages,
            updatedAt: summary?.updatedAt || detail?.updatedAt || "",
            requestedAt: summary?.requestedAt || detail?.requestedAt || "",
          });
        };

        const groupOvertimeRequests = (requests, todayStr) => {
          const items = (requests || []).filter((i) => i && i.date);
          const inBucket = (bucket, dir) => items.filter((i) => i.bucket === bucket).sort((a, b) => dir * a.date.localeCompare(b.date));
          const approved = inBucket("approved", -1);
          const ongoing = inBucket("ongoing", -1);
          const pending = inBucket("pending", -1);
          const rejected = inBucket("rejected", -1);

          const totalApprovedHrs = Number(approved.reduce((s, i) => s + (Number(i.hours) || 0), 0).toFixed(2));
          const totalPendingHrs = Number([...pending, ...ongoing].filter((i) => i.status !== "approved").reduce((s, i) => s + (Number(i.hours) || 0), 0).toFixed(2));
          const totalRejectedHrs = Number(rejected.reduce((s, i) => s + (Number(i.hours) || 0), 0).toFixed(2));

          return Object.freeze({
            ongoing,
            pending,
            approved,
            rejected,
            totalApprovedHrs,
            totalPendingHrs,
            totalRejectedHrs,
            countApproved: approved.length,
            countPending: pending.length + ongoing.filter((i) => i.status !== "approved").length,
            approvedCount: approved.length,
            pendingCount: pending.length + ongoing.filter((i) => i.status !== "approved").length,
          });
        };

        const SPECIAL_DAYS_MIN_VERSION = 1;
        const SPECIAL_DAYS_MAX_CHARS = 512 * 1024;
        const EVENT_NAME_MAX = 60;
        const HHMM_PATTERN = /^([01]\d|2[0-4]):([0-5]\d)$/;
        const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
        const parseHHMM = (s) => {
          const m = HHMM_PATTERN.exec(String(s ?? "").trim());
          if (!m) return null;
          const dec = Number(m[1]) + Number(m[2]) / 60;
          return dec <= 24 ? dec : null;
        };
        const isRealDate = (ymd) => YMD_PATTERN.test(ymd) && new Date(utcOf(ymd)).toISOString().slice(0, 10) === ymd;

        const parseSpecialEvent = (raw) => {
          if (!raw || typeof raw !== "object") return { reason: "not an object" };
          const date = String(raw.date ?? "").trim();
          if (!isRealDate(date)) return { reason: `date ${JSON.stringify(raw.date)} is not YYYY-MM-DD` };
          const name = String(raw.name ?? "").trim().slice(0, EVENT_NAME_MAX);
          if (!name) return { reason: "name missing" };
          const allDay = raw.allDay === true;
          const clockOutFrom = raw.clockOutFrom == null ? null : parseHHMM(raw.clockOutFrom);
          const clockInFrom = raw.clockInFrom == null ? null : parseHHMM(raw.clockInFrom);
          if (raw.clockOutFrom != null && clockOutFrom === null) return { reason: `clockOutFrom ${JSON.stringify(raw.clockOutFrom)} is not HH:MM` };
          if (raw.clockInFrom != null && clockInFrom === null) return { reason: `clockInFrom ${JSON.stringify(raw.clockInFrom)} is not HH:MM` };
          if (!allDay && clockOutFrom === null && clockInFrom === null) return { reason: "needs clockOutFrom, clockInFrom or allDay" };
          const time = typeof raw.time === "string" ? raw.time.trim().slice(0, 20) : "";
          return { event: Object.freeze({ date, name, time, allDay, clockOutFrom, clockInFrom }) };
        };

        const parseSpecialDays = (text) => {
          if (typeof text !== "string" || text.length > SPECIAL_DAYS_MAX_CHARS) return null;
          let json;
          try {
            json = JSON.parse(text.replace(/^﻿/, ""));
          } catch (e) {
            return null;
          }
          const version = json?.version ?? SPECIAL_DAYS_MIN_VERSION;
          if (!json || typeof json !== "object" || !Number.isFinite(version) || version < SPECIAL_DAYS_MIN_VERSION || !Array.isArray(json.events)) return null;
          const parsed = json.events.map((raw, index) => ({ index, ...parseSpecialEvent(raw) }));
          return Object.freeze({
            events: parsed.filter((p) => p.event).map((p) => p.event),
            rejected: parsed.filter((p) => !p.event).map(({ index, reason }) => Object.freeze({ index, reason })),
          });
        };

        const eventWindowsFor = (events, shift) => {
          const whole = { start: shift.start, end: shift.end };
          const windows = (events || []).flatMap((e) => {
            if (e.allDay) return [whole];
            const out = e.clockOutFrom !== null && e.clockOutFrom < shift.end ? [{ start: Math.max(e.clockOutFrom, shift.start), end: shift.end }] : [];
            const inn = e.clockInFrom !== null && e.clockInFrom > shift.start ? [{ start: shift.start, end: Math.min(e.clockInFrom, shift.end) }] : [];
            return [...out, ...inn];
          });
          return mergeIntervals(windows);
        };

        const eventOverlapHrs = (eventWindows, inHour, outHour) =>
          inHour == null || outHour == null || outHour <= inHour ? 0 : round(intersectLength(eventWindows, { start: inHour, end: outHour }));

        const eventReleaseLabel = (events) => {
          const outs = events.map((e) => e.clockOutFrom).filter((t) => t !== null);
          return outs.length ? formatWindow({ start: Math.min(...outs), end: 0 }).split("–")[0] : "";
        };

        const LATE_IN_LIMIT_SECS = 30 * 60 + 59; // 1859s: up to 30m 59s is on time
        const EARLY_OUT_GRACE_SECS = 30 * 60;    // 1800s: 30m before checkout is on time (18:30:00 is not early)
        const PUNCTUALITY_GRACE_HRS = 0.5;
        const toSec = (h) => Math.round(h * 3600);
        const lateInDeadline = (schedule) => (schedule?.earliestCheckin == null ? null : schedule.earliestCheckin + PUNCTUALITY_GRACE_HRS);
        const earlyOutDeadline = (schedule) => (schedule?.earliestCheckout == null ? null : schedule.earliestCheckout - PUNCTUALITY_GRACE_HRS);
        const isLateIn = (schedule, inHour) => inHour != null && schedule?.earliestCheckin != null && toSec(inHour) > (toSec(schedule.earliestCheckin) + LATE_IN_LIMIT_SECS);
        const isLeftEarly = (schedule, outHour) => outHour != null && schedule?.earliestCheckout != null && toSec(outHour) < (toSec(schedule.earliestCheckout) - EARLY_OUT_GRACE_SECS);
        const hhmm = (dec) => formatWindow({ start: dec, end: 0 }).split("–")[0];
        const durLabel = (hrs) => {
          const mins = Math.round(hrs * 60);
          const h = Math.floor(mins / 60);
          return h ? `${h}h${mins % 60 ? ` ${String(mins % 60).padStart(2, "0")}m` : ""}` : `${mins}m`;
        };

        const eventChecksOf = (events, shift) => {
          const timed = (events || []).filter((e) => !e.allDay);
          const releases = timed.some((e) => e.clockOutFrom !== null);
          const lateStart = timed.some((e) => e.clockInFrom !== null);
          if (releases && lateStart) return "none";
          if (releases) return "in";
          return lateStart ? "out" : null;
        };

        const uncountedPunchHrs = ({ schedule, shift, inHour = null, outHour = null }) => {
          if (schedule?.mode !== "window" || !shift || inHour == null || outHour == null || outHour <= inHour) return 0;
          const blocked = subtractIntervals([{ start: shift.mealStart, end: shift.mealEnd }], [{ start: schedule.earliestCheckin, end: schedule.earliestCheckout }]);
          return round(intersectLength(blocked, { start: inHour, end: outHour }));
        };

        const leaveWorkedHrs = ({ schedule, shift, inHour = null, outHour = null }) => {
          if (schedule?.mode !== "window" || !shift || inHour == null || outHour == null || outHour <= inHour) return 0;
          const leave = workIntervalsOf(shift).flatMap((w) => schedule.windows.map((l) => ({ start: Math.max(w.start, l.start), end: Math.min(w.end, l.end) }))).filter((i) => i.end > i.start);
          return round(intersectLength(leave, { start: inHour, end: outHour }));
        };

        const punctualityFlags = ({ schedule, inHour = null, outHour = null, eventChecks = null, isClockOutPending = false }) => {
          if (!schedule || schedule.mode === "event-full" || schedule.mode === "full" || eventChecks === "none") return Object.freeze({ late: null, early: null });
          const late = eventChecks !== "out" && isLateIn(schedule, inHour)
            ? Object.freeze({ badge: "LATE", detail: `Clocked in ${hhmm(inHour)} · on time until ${hhmm(lateInDeadline(schedule))}` })
            : null;
          const early = !isClockOutPending && eventChecks !== "in" && isLeftEarly(schedule, outHour)
            ? Object.freeze({ badge: "EARLY", detail: `Clocked out ${hhmm(outHour)} · ${durLabel(schedule.earliestCheckout - outHour)} before ${hhmm(schedule.earliestCheckout)}` })
            : null;
          return Object.freeze({ late, early });
        };

        const judgeEventDay = ({ events = [], shift, schedule, inHour = null, outHour = null }) => {
          const checks = shift && schedule && schedule.mode !== "event-full" && schedule.mode !== "full" ? eventChecksOf(events, shift) : null;
          if (!checks) return Object.freeze({ isEventDay: false, verdict: null, checks: null });
          const verdictOf = () => {
            if (inHour == null && outHour == null) return "no-punches";
            if (checks === "none") return "pass";
            if (checks === "in") {
              if (inHour == null) return "missing-in";
              return isLateIn(schedule, inHour) ? "late-in" : "pass";
            }
            if (outHour == null) return "missing-out";
            return isLeftEarly(schedule, outHour) ? "left-early" : "pass";
          };
          return Object.freeze({ isEventDay: true, verdict: verdictOf(), checks });
        };

        const explainShortfall = ({ isSynced, inHour, outHour, corrections = [], pendingPTO = null, schedule, shift, events = [], shortByHrs = 0, eventVerdict = null }) => {
          const hasIn = inHour != null;
          const hasOut = outHour != null;
          const reason = (code, badge, detail, action = "") => Object.freeze({ code, badge, detail, action });
          const rejectedFor = (kind) => corrections.find((c) => c.kind === kind && c.status === "rejected");
          const release = eventReleaseLabel(events);

          if (!isSynced) return reason("not-synced", "SYNC?", "Attendance for this day is not synced yet", "Press Sync");
          if (corrections.some((c) => c.status === "pending")) return reason("fix-pending", "FIX ⏳", "Forgot-punch request awaiting approval — hours may change", "");
          const rejected = (!hasIn && rejectedFor("in")) || (!hasOut && rejectedFor("out"));
          if (rejected) return reason("fix-rejected", "FIX ❌", `Forgot-${rejected.kind === "in" ? "clock-in" : "clock-out"} request rejected${rejected.note ? ` · ${rejected.note}` : ""}`, "Resubmit on the HR Portal");
          if (pendingPTO) return reason("leave-pending", "LEAVE ⏳", `${pendingPTO.type} ${pendingPTO.hours}h awaiting approval on Deel — counts once approved`, "");
          if (eventVerdict === "late-in") return reason("late-in", "LATE", `Arrived ${hhmm(inHour)} on an event day · clock in by ${hhmm(lateInDeadline(schedule))}`, "");
          if (eventVerdict === "left-early") return reason("left-early", "EARLY", `Left ${hhmm(outHour)} on a late-start event day · clock out from ${hhmm(schedule.earliestCheckout)}`, "Forgot to apply partial leave?");
          if (hasIn && !hasOut) return reason("missing-out", "OUT?", `No clock-out after ${hhmm(inHour)}. Forgot to clock out?`, "Submit a forgot-punch request on the HR Portal");
          if (!hasIn && hasOut) return reason("missing-in", "IN?", `No clock-in before ${hhmm(outHour)}. Forgot to clock in?`, "Submit a forgot-punch request on the HR Portal");
          if (!hasIn && !hasOut) return reason("no-punches", "NO PUNCH", "No attendance. Forgot both punches, or forgot to apply leave?", "Forgot-punch request on the HR Portal, or leave on Deel");
          if (isLeftEarly(schedule, outHour)) {
            const why = release ? ` (event release ${release})` : schedule.windows?.length ? " (after your PTO window)" : "";
            return reason("left-early", "EARLY", `Left ${hhmm(outHour)}, ${durLabel(schedule.earliestCheckout - outHour)} before ${hhmm(schedule.earliestCheckout)}${why}`, "Forgot to apply partial leave?");
          }
          if (isLateIn(schedule, inHour)) {
            return reason("late-in", "LATE", `Arrived ${hhmm(inHour)} on a ${shift.label} shift · short ${durLabel(shortByHrs)}`, "");
          }
          return reason("short", "", `Short by ${durLabel(shortByHrs)}`, "");
        };

        const summarizeMonth = (days) => {
          const counted = (days || []).filter((d) => d.isCounted);
          const worked = counted.filter((d) => !d.isFullPTO);
          const sum = (list, pick) => round(list.reduce((s, d) => s + pick(d), 0));
          const hasHours = (d) => d.actualHrs > 0;
          const actualHrs = sum(worked, (d) => d.effectiveHrs);
          const targetHrs = sum(worked, (d) => d.baselineHrs);
          return Object.freeze({
            workedDays: counted.length,
            fullPtoDays: counted.length - worked.length,
            partialPtoDays: worked.filter((d) => d.isPartialPTO).length,
            officeDays: worked.filter((d) => hasHours(d) && !d.isWFH).length,
            wfhDays: worked.filter((d) => hasHours(d) && d.isWFH).length,
            officeHrs: sum(worked.filter((d) => !d.isWFH), (d) => d.actualHrs),
            wfhHrs: sum(worked.filter((d) => d.isWFH), (d) => d.actualHrs),
            ptoCreditHrs: sum(worked, (d) => d.ptoCredit - d.eventCredit),
            eventCreditHrs: sum(worked, (d) => d.effectiveHrs - d.actualHrs - (d.ptoCredit - d.eventCredit)),
            actualHrs,
            targetHrs,
            netHrs: round(actualHrs - targetHrs),
          });
        };

        const WFH_RECHECK_CODES = new Set(["no-punches", "missing-in", "missing-out", "fix-pending"]);
        const SHORT_DAY_RECHECK_MS = 24 * 3600 * 1000;
        const pickWfhSyncDates = (candidates, { nowMs, limit = 7 }) => {
          const newestFirst = [...(candidates || [])].sort((a, b) => b.dateStr.localeCompare(a.dateStr));
          const urgent = newestFirst.filter((c) => WFH_RECHECK_CODES.has(c.shortfallCode)).map((c) => c.dateStr);
          const isStaleShort = (c) => c.isShort && !(nowMs - (c.gasCheckedAt || 0) < SHORT_DAY_RECHECK_MS);
          const routine = newestFirst
            .filter((c) => !urgent.includes(c.dateStr) && (c.isForced || !c.gasSynced || c.needsMigration || isStaleShort(c)))
            .slice(0, limit)
            .map((c) => c.dateStr);
          return Object.freeze({ urgent, routine });
        };

        const PTO_KINDS = Object.freeze([
          { key: "annual", icon: "🏝️", label: "Annual", pattern: /annual|特休|年假/i },
          { key: "sick", icon: "🤒", label: "Sick", pattern: /sick|病假/i },
          { key: "family", icon: "👪", label: "Family care", pattern: /family|家庭照顧/i },
          { key: "compensatory", icon: "⏱️", label: "Compensatory", pattern: /compensat|補休/i },
          { key: "birthday", icon: "🎂", label: "Birthday", pattern: /birthday|生日/i },
          { key: "marriage", icon: "💍", label: "Marriage", pattern: /marriage|wedding|婚假/i },
          { key: "bereavement", icon: "🕯️", label: "Bereavement", pattern: /bereave|funeral|喪假/i },
          { key: "parental", icon: "🍼", label: "Parental", pattern: /maternity|paternity|parental|產假|陪產/i },
          { key: "menstrual", icon: "🌸", label: "Menstrual", pattern: /menstrua|生理/i },
          { key: "personal", icon: "👤", label: "Personal", pattern: /personal|事假/i },
        ]);
        const OTHER_PTO_KIND = Object.freeze({ key: "other", icon: "🌴", label: "Leave" });
        const ptoKindOf = (typeName) => {
          const kind = PTO_KINDS.find((k) => k.pattern.test(String(typeName || "")));
          return kind ? Object.freeze({ key: kind.key, icon: kind.icon, label: kind.label }) : OTHER_PTO_KIND;
        };
        const ptoIconsOf = (typeNames) => [...new Set(String(typeNames || "").split(" + ").map((t) => ptoKindOf(t).icon))].join("");

        const COUNTED_REASONS = new Set(["counted", "full-pto"]);
        const isCountedReason = (reason) => COUNTED_REASONS.has(reason);
        const countedReason = (d) => {
          if (d.isFuture) return "future";
          if (d.isToday) return "today";
          if (d.isYesterdayGrace) return "yesterday-lag";
          if (d.isIgnored) return "ignored";
          if (d.isWfhExcluded) return "wfh-excluded";
          if (d.isEventDay) return "event";
          if (!d.isWorkingDay) return d.isPublicHoliday ? "holiday" : d.isWeekend ? "weekend" : "no-punches";
          return d.isFullPTO ? "full-pto" : "counted";
        };

        const explainMonth = (rows) => {
          const sorted = [...(rows || [])]
            .map((d) => {
              const reason = d.countedReason ?? countedReason(d);
              return { ...d, countedReason: reason, isCounted: isCountedReason(reason) };
            })
            .sort((a, b) => String(a.dateStr).localeCompare(String(b.dateStr)));
          let effectiveSum = 0;
          let baselineSum = 0;
          const lines = sorted.map((d) => {
            const included = d.isCounted && !d.isFullPTO;
            if (included) {
              effectiveSum += d.effectiveHrs;
              baselineSum += d.baselineHrs;
            }
            const ptoCreditHrs = included ? round(d.ptoCredit - d.eventCredit) : 0;
            return Object.freeze({
              dateStr: d.dateStr,
              reason: d.countedReason,
              included,
              officeHrs: included && !d.isWFH ? round(d.actualHrs) : 0,
              wfhHrs: included && d.isWFH ? round(d.actualHrs) : 0,
              ptoCreditHrs,
              eventCreditHrs: included ? round(d.effectiveHrs - d.actualHrs - ptoCreditHrs) : 0,
              effectiveHrs: included ? round(d.effectiveHrs) : 0,
              baselineHrs: included ? round(d.baselineHrs) : 0,
              flexHrs: included ? round(d.effectiveHrs - d.baselineHrs) : 0,
              runningNetHrs: round(round(effectiveSum) - round(baselineSum)),
            });
          });
          const excluded = sorted
            .filter((d) => !d.isCounted)
            .reduce((acc, d) => ({ ...acc, [d.countedReason]: (acc[d.countedReason] || 0) + 1 }), {});
          return Object.freeze({ lines, totals: Object.freeze({ ...summarizeMonth(sorted), excluded: Object.freeze(excluded) }) });
        };

        const EVENT_DAY_NOT_COUNTED = "Hours on event days are shown but not counted in Net Balance";
        const eventCheckText = (checks, schedule) => checks === "in" ? `only your clock-in is checked (by ${hhmm(lateInDeadline(schedule))}, start + 30m 59s grace)`
          : checks === "out" ? `only your clock-out is checked (from ${hhmm(schedule.earliestCheckout)})`
          : "no punch time is checked";
        const arrow = (from, to) => `${hhmm(from)} → ${hhmm(to)}`;
        const explainDayTarget = ({ shift, schedule, ptoHrs = 0, isFullPTO = false, events = [], isEventDay = false, ptoType = "" }) => {
          const result = (steps) => Object.freeze({ steps: Object.freeze(steps), requiredHrs: schedule.span, creditHrs: schedule.ptoCredit });
          const leave = ptoType || "Leave";
          const names = events.map((e) => e.name).join(" + ") || "Company event";
          const shiftLine = `Shift ${formatWindow(shift)} = ${durLabel(GROSS_SHIFT_HRS)} gross, lunch ${formatWindow({ start: shift.mealStart, end: shift.mealEnd })} included`;
          const creditLine = `+ ${durLabel(schedule.ptoCredit)} credit (${durLabel(GROSS_SHIFT_HRS)} − ${durLabel(schedule.span)}) → target ${durLabel(GROSS_SHIFT_HRS)}`;

          if (isFullPTO || schedule.mode === "full") return result([`${leave} covers the whole day → nothing required`, `+ ${durLabel(GROSS_SHIFT_HRS)} credit`]);
          if (schedule.mode === "event-full") return result([`🎉 ${names} covers the whole shift → nothing required`, `+ ${durLabel(GROSS_SHIFT_HRS)} event credit`]);
          if (isEventDay) return result([`🎉 ${names}: ${eventCheckText(eventChecksOf(events, shift), schedule)}`, EVENT_DAY_NOT_COUNTED]);
          if (schedule.mode === "legacy") {
            return result([
              shiftLine,
              `− ${leave} ${durLabel(ptoHrs)} from Deel, no time window`,
              `${durLabel(GROSS_SHIFT_HRS)} − ${durLabel(ptoHrs)} = ${durLabel(schedule.span)} required, earliest out ${hhmm(schedule.earliestCheckout)}`,
              creditLine,
            ]);
          }
          if (schedule.mode === "window-outside") {
            return result([shiftLine, `${leave} ${schedule.windows.map(formatWindow).join(", ")} is outside your shift → full ${durLabel(GROSS_SHIFT_HRS)} required`]);
          }
          if (schedule.mode === "window") {
            const lunchOutside = schedule.earliestCheckin >= shift.mealEnd || schedule.earliestCheckout <= shift.mealStart;
            const lunchNote = lunchOutside ? ` · lunch ${formatWindow({ start: shift.mealStart, end: shift.mealEnd })} also inside your leave` : "";
            return result([
              shiftLine,
              `− ${leave} ${schedule.windows.map(formatWindow).join(", ")}${lunchNote}`,
              `→ punch window ${arrow(schedule.earliestCheckin, schedule.earliestCheckout)} = ${durLabel(schedule.span)} required`,
              creditLine,
            ]);
          }
          return result([shiftLine, `→ punch window ${arrow(schedule.earliestCheckin, schedule.earliestCheckout)} = ${durLabel(schedule.span)} required`]);
        };

        const HEATMAP_CELL_MIN = 34;
        const HEATMAP_CELL_MAX = 96;
        const HEATMAP_GAP_PX = 4;
        const HEATMAP_WIDTH_MIN = 14;
        const HEATMAP_WIDTH_DEFAULT = 24;
        const HEATMAP_WIDTH_MAX = 96;
        const clampNum = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
        const heatmapLayout = ({ weeks, availablePx, minWidthPx = HEATMAP_WIDTH_DEFAULT, maxWidthPx = HEATMAP_WIDTH_MAX }) => {
          const minPx = clampNum(Math.round(Number(minWidthPx) || HEATMAP_WIDTH_DEFAULT), HEATMAP_WIDTH_MIN, HEATMAP_WIDTH_MAX);
          const maxPx = Math.max(minPx, Math.min(HEATMAP_WIDTH_MAX, Number(maxWidthPx) || HEATMAP_WIDTH_MAX));
          if (!(weeks > 0)) return Object.freeze({ cellPx: maxPx, scrolls: false });
          const fitPx = Math.floor(((availablePx || 0) - HEATMAP_GAP_PX * (weeks - 1)) / weeks);
          if (fitPx < minPx) return Object.freeze({ cellPx: minPx, scrolls: true });
          return Object.freeze({ cellPx: Math.min(maxPx, fitPx), scrolls: false });
        };

        const ptoShareOf = ({ ptoCredit, effectiveHrs }) =>
          effectiveHrs > 0 && ptoCredit > 0 ? clampNum(ptoCredit / effectiveHrs, 0.25, 0.75) : 0;

        const DAY_MS = 86400000;
        const WEEK_MS = 7 * DAY_MS;
        const MAX_HISTORY_WEEKS = 522;
        const strictUtcOf = (dateStr) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr));
          return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
        };
        const ymdOfUtc = (ms) => new Date(ms).toISOString().slice(0, 10);
        const sundayOf = (ms) => ms - new Date(ms).getUTCDay() * DAY_MS;

        const weekColumns = (firstStr, lastStr) => {
          const first = strictUtcOf(firstStr);
          const last = strictUtcOf(lastStr);
          if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return [];
          const lastSunday = sundayOf(last);
          const weeks = Math.min(MAX_HISTORY_WEEKS, Math.round((lastSunday - sundayOf(first)) / WEEK_MS) + 1);
          const firstSunday = lastSunday - (weeks - 1) * WEEK_MS;
          const columns = [];
          for (let w = 0; w < weeks; w++) {
            const column = [];
            for (let d = 0; d < 7; d++) column.push(ymdOfUtc(firstSunday + w * WEEK_MS + d * DAY_MS));
            columns.push(Object.freeze(column));
          }
          return Object.freeze(columns);
        };

        const periodStartOf = (t, period) =>
          period === "month" ? `${ymdOfUtc(t).slice(0, 7)}-01` : ymdOfUtc(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS);
        const bucketByPeriod = (rows, period) => {
          const byPeriod = new Map();
          for (const r of rows || []) {
            const t = strictUtcOf(r.dateStr);
            if (!Number.isFinite(t)) continue;
            const periodStart = periodStartOf(t, period);
            const w = byPeriod.get(periodStart) || { periodStart, effectiveHrs: 0, baselineHrs: 0, actualHrs: 0, days: 0 };
            byPeriod.set(periodStart, {
              periodStart,
              effectiveHrs: round(w.effectiveHrs + (r.effectiveHrs || 0)),
              baselineHrs: round(w.baselineHrs + (r.baselineHrs || 0)),
              actualHrs: round(w.actualHrs + (r.actualHrs || 0)),
              days: w.days + 1,
            });
          }
          return [...byPeriod.values()].sort((a, b) => a.periodStart.localeCompare(b.periodStart)).map((w) => Object.freeze(w));
        };

        const ALARM_RING_GRACE_MS = 15 * 60e3;
        const ALARM_NOTICE_GRACE_MS = 2 * 60e3;
        const ALARM_EARLY_TOLERANCE_MS = 1000;
        const alarmTriggerAction = ({ triggerTimeMs, nowMs, val }) => {
          const lateMs = nowMs - triggerTimeMs;
          if (lateMs < -ALARM_EARLY_TOLERANCE_MS) return "skip";
          if (val === 0) return lateMs <= ALARM_RING_GRACE_MS ? "ring" : "skip";
          return lateMs <= ALARM_NOTICE_GRACE_MS ? "notify" : "skip";
        };

        const planAlarmSoundMigration = ({ stored, soundType, targetVersion, defaultSound }) => {
          let prev = null;
          try {
            prev = JSON.parse(stored);
          } catch {}
          if (prev && Number(prev.version) >= targetVersion) return { apply: false, next: prev };
          const previous = soundType || defaultSound;
          return { apply: true, next: { version: targetVersion, previous, decided: previous === defaultSound } };
        };

        const MONTH_RE = /^(\d{4})-(\d{2})-\d{2}$/;
        const gasRequestMonths = (dateStr, todayStr) => {
          const date = MONTH_RE.exec(String(dateStr));
          const today = MONTH_RE.exec(String(todayStr));
          if (!date || !today || dateStr > todayStr) return [];
          const [y, m] = [Number(date[1]), Number(date[2])];
          const nextMonth = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
          const ownMonth = dateStr.slice(0, 7);
          return nextMonth <= todayStr.slice(0, 7) ? [ownMonth, nextMonth] : [ownMonth];
        };

        const withDeadline = (promise, ms, onLate) =>
          new Promise((resolve) => {
            let done = false;
            const timer = setTimeout(() => {
              if (done) return;
              done = true;
              resolve(onLate ? onLate() : undefined);
            }, ms);
            Promise.resolve(promise).then(
              (value) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(value);
              },
              () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(undefined);
              },
            );
          });

        const mapPool = async (items, limitOrFn, fnOrLimit) => {
          const limit = typeof limitOrFn === "number" ? limitOrFn : typeof fnOrLimit === "number" ? fnOrLimit : 1;
          const fn = typeof limitOrFn === "function" ? limitOrFn : fnOrLimit;
          const list = [...(items || [])];
          const results = new Array(list.length);
          let next = 0;
          const worker = async () => {
            while (next < list.length) {
              const i = next++;
              try {
                results[i] = { ok: true, value: await fn(list[i], i) };
              } catch (error) {
                results[i] = { ok: false, error };
              }
            }
          };
          const workers = Math.min(Math.max(1, Math.floor(limit) || 1), list.length);
          await Promise.all(Array.from({ length: workers }, worker));
          return results;
        };

        return Object.freeze({
          GROSS_SHIFT_HRS, FULL_PTO_HRS, GRADE_THRESHOLDS, SHIFT_LABELS,
          HEATMAP_CELL_MIN, HEATMAP_CELL_MAX, HEATMAP_GAP_PX, MAX_HISTORY_WEEKS, HEATMAP_WIDTH_MIN, HEATMAP_WIDTH_DEFAULT, HEATMAP_WIDTH_MAX,
          LATE_IN_LIMIT_SECS, EARLY_OUT_GRACE_SECS, PUNCTUALITY_GRACE_HRS,
          parseSpecialDays, eventWindowsFor, eventOverlapHrs, eventReleaseLabel, explainShortfall, judgeEventDay, punctualityFlags, uncountedPunchHrs, leaveWorkedHrs, eventCheckText, EVENT_DAY_NOT_COUNTED, ptoKindOf, ptoIconsOf,
          summarizeMonth, pickWfhSyncDates, countedReason, isCountedReason, explainMonth, explainDayTarget,
          heatmapLayout, ptoShareOf, weekColumns, bucketByPeriod, mapPool, withDeadline, gasRequestMonths, alarmTriggerAction, planAlarmSoundMigration,
          shiftFromLabel, resolveShift, resolveShiftFromHistory, parsePtoWindows, disambiguateWindows, findBestPtoWindows,
          computeDaySchedule, gradeDay, isGoalMet, formatWindow,
          normalizeGasType, normalizeGasTime, normalizeGasDate, normalizeReviewStatus,
          parseGasEnvelope, classifyGasPunches, resolvePunches,
          summarizeEntitlements, pickCarryoverSyncTargets, pickHeroBalance, formatAmount, formatBalance, groupPtoRequests, ymdOf,
          toOvertimeItem, groupOvertimeRequests,
        });
      })();
      // @@work-rules:end

      const ALARM_SOUND_MIGRATION_KEY = "IKG_ALARM_SOUND_MIGRATION";
      const ALARM_SOUND_MIGRATION_VERSION = 1;
      const readAlarmSoundMigration = () => {
        const settings = getSettings();
        const { apply, next } = IkgWorkRules.planAlarmSoundMigration({
          stored: localStorage.getItem(ALARM_SOUND_MIGRATION_KEY),
          soundType: settings.soundType,
          targetVersion: ALARM_SOUND_MIGRATION_VERSION,
          defaultSound: DEFAULT_SOUND,
        });
        if (apply) {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, soundType: DEFAULT_SOUND }));
          localStorage.setItem(ALARM_SOUND_MIGRATION_KEY, JSON.stringify(next));
          IkgLog.info(`🎵 Alarm sound switched from "${next.previous}" to the new default "${DEFAULT_SOUND}"`);
        }
        return next;
      };
      readAlarmSoundMigration();

      const soundLabel = (soundType) => {
        if (soundType === "custom") return getSettings().mp3Name || "your uploaded MP3";
        return PRO_TRACKS.find((t) => t.id === soundType)?.name || soundType;
      };

      const SOUND_PROMPT_DELAY_MS = 1200;
      const SOUND_TOAST_EXIT_MS = 250;
      let soundPromptSnoozed = false;
      let soundPromptTimer = null;
      const openAlarmSoundPrompt = () => {
        const toast = document.getElementById("ikg-sound-toast");
        if (!toast || soundPromptSnoozed || readAlarmSoundMigration().decided || toast.classList.contains("open") || soundPromptTimer) return;
        soundPromptTimer = setTimeout(() => {
          soundPromptTimer = null;
          showAlarmSoundToast(toast);
        }, SOUND_PROMPT_DELAY_MS);
      };
      const showAlarmSoundToast = (toast) => {
        const state = readAlarmSoundMigration();
        if (state.decided) return;
        const preview = document.getElementById("snd-preview");
        const keep = document.getElementById("snd-keep");
        const setPreviewing = (on) => {
          preview.textContent = on ? "⏹ Stop" : "▶ Preview";
          preview.setAttribute("aria-pressed", String(on));
          toast.classList.toggle("is-playing", on);
        };
        const hide = () => {
          AudioEngine.stop();
          setPreviewing(false);
          toast.classList.remove("open");
          setTimeout(() => { if (!toast.classList.contains("open")) toast.hidden = true; }, SOUND_TOAST_EXIT_MS);
        };
        const decide = (soundType) => {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...getSettings(), soundType }));
          localStorage.setItem(ALARM_SOUND_MIGRATION_KEY, JSON.stringify({ ...state, decided: true }));
          hide();
          renderSettings();
          IkgLog.info(`🎵 Alarm sound set to "${soundType}"`);
        };
        keep.textContent = `Keep ${soundLabel(state.previous)} instead`;
        keep.hidden = state.previous === DEFAULT_SOUND;
        setPreviewing(false);
        preview.onclick = () => {
          const on = preview.getAttribute("aria-pressed") !== "true";
          if (on) AudioEngine.play(DEFAULT_SOUND);
          else AudioEngine.stop();
          setPreviewing(on);
        };
        document.getElementById("snd-accept").onclick = () => decide(DEFAULT_SOUND);
        keep.onclick = () => decide(state.previous);
        document.getElementById("snd-later").onclick = () => {
          soundPromptSnoozed = true;
          hide();
        };
        toast.onkeydown = (e) => { if (e.key === "Escape") document.getElementById("snd-later").click(); };
        toast.hidden = false;
        void toast.offsetWidth;
        toast.classList.add("open");
      };

      const populateMonthSelect = (selectId, localCache, currentVal) => {
        const selectEl = document.getElementById(selectId);
        if (!selectEl) return currentVal;
        const months = new Set();
        Object.keys(localCache).forEach((dateStr) => { if (localCache[dateStr] && localCache[dateStr].workHours) months.add(dateStr.substring(0, 7)); });
        const sortedMonths = Array.from(months).sort().reverse();
        const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const currentOptions = Array.from(selectEl.options).map((o) => o.value);
        if (JSON.stringify(currentOptions) !== JSON.stringify(sortedMonths)) {
          selectEl.innerHTML = "";
          if (sortedMonths.length === 0) { selectEl.innerHTML = `<option value="">No Data</option>`; return ""; }
          const years = [...new Set(sortedMonths.map((m) => m.slice(0, 4)))];
          selectEl.innerHTML = years.map((yyyy) => `<optgroup label="${yyyy}">${sortedMonths
            .filter((m) => m.startsWith(yyyy))
            .map((m) => `<option value="${m}">${monthNames[parseInt(m.slice(5), 10) - 1]} ${yyyy}</option>`)
            .join("")}</optgroup>`).join("");
        }
        if (currentVal && sortedMonths.includes(currentVal)) { selectEl.value = currentVal; return currentVal; }
        else if (sortedMonths.length > 0) { selectEl.value = sortedMonths[0]; return sortedMonths[0]; }
        return "";
      };

      // 🎯 RESTORED GLOBAL TIME FUNCTIONS (Duplicates Removed)
      const formatTime = (ms) => {
        if (!ms) return "--:--";
        const showSecs = getSettings().showSeconds;
        const opts = { hour: "2-digit", minute: "2-digit", hour12: false };
        if (showSecs) opts.second = "2-digit";
        return new Date(ms).toLocaleTimeString([], opts);
      };

      const msToTimeString = (ms) => {
        if (isNaN(ms) || ms === 0) return "--:--";
        const showSecs = getSettings().showSeconds;
        const opts = {
          timeZone: "UTC",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        };
        if (showSecs) opts.second = "2-digit";
        return new Date(ms).toLocaleTimeString([], opts);
      };

      const formatDurFromDec = (decimalHours, isDelta = false) => {
        if (isNaN(decimalHours)) return "--";
        const showSecs = getSettings().showSeconds;
        const isNeg = decimalHours < 0;
        const totalSeconds = Math.round(Math.abs(decimalHours) * 3600);
        const h = Math.floor(totalSeconds / 3600), m = Math.floor((totalSeconds % 3600) / 60), s = totalSeconds % 60;
        const pad = (n) => String(n).padStart(2, "0");
        let res = "";
        if (h > 0) res = showSecs ? `${h}h ${pad(m)}m ${pad(s)}s` : `${h}h ${pad(m)}m`;
        else res = showSecs ? `${m}m ${pad(s)}s` : `${m}m`;
        if (totalSeconds === 0) res = showSecs ? "0m 00s" : "0m";
        return isDelta ? (isNeg ? `-${res}` : `+${res}`) : res;
      };

      // --- DEEL PTO AUTO-SYNC ENGINE ---
      const DEEL_HUNT_COOLDOWN_MS = 15 * 60e3;
      const DEEL_HUNT_TIMEOUT_MS = 60e3;
      let deelHunt = null;

      const isDeelHuntCoolingDown = () => Date.now() - GM_getValue("IKG_DEEL_HUNT_FAILED_AT", 0) < DEEL_HUNT_COOLDOWN_MS;

      const ensureDeelToken = () => {
        const existingToken = GM_getValue("IKG_DEEL_TOKEN", null);
        if (existingToken) return Promise.resolve(existingToken);
        if (!autopilotPrefs().deel) {
          IkgLog.info("Deel auto sign-in is off; waiting for a manual Deel login.");
          updateHeaderStatus(`🔒 Deel sign-in needed — <a href="https://ikg.deel.team/" target="_blank" rel="noopener" style="color:inherit; text-decoration:underline;">Open Deel</a>`, "var(--warn)");
          return Promise.resolve(null);
        }
        if (!deelHunt) deelHunt = huntDeelToken().finally(() => { deelHunt = null; });
        return deelHunt;
      };

      const huntDeelToken = () => {
        return new Promise((resolve) => {
          const errorMsg = "⚠️ Deel Auth Token missing! You might not have logged into Deel (ikg.deel.team) in this browser before.";
          IkgLog.warn(`${errorMsg} Opening background tab to auto-snatch...`);
          updateHeaderStatus("Auto-Syncing PTO...", "var(--warn)");

          // 🎟️ Enable SSO Autopilot Pass for Deel + Google SSO
          GM_setValue("IKG_SSO_TRIGGERED", Date.now());

          const deelTab = GM_openInTab("https://ikg.deel.team/", {
            active: false,
            insert: true,
          });

          if (!deelTab) {
            IkgLog.error("❌ Failed to open Deel background tab. Check Tampermonkey popup/tab permissions.");
            alert(`${errorMsg}\n\nPlease open https://ikg.deel.team/ in a new tab, log in once manually, then try syncing again.`);
            return resolve(null);
          }

          const listenerId = GM_addValueChangeListener(
            "IKG_DEEL_TOKEN",
            function (name, old_value, new_value) {
              if (new_value) {
                IkgLog.info("✅ Token caught from Deel tab! Closing background tab...");
                GM_removeValueChangeListener(listenerId);
                GM_setValue("IKG_DEEL_HUNT_FAILED_AT", 0);
                try { deelTab.close(); } catch (e) {}
                resolve(new_value);
              }
            }
          );

          setTimeout(() => {
            GM_removeValueChangeListener(listenerId);
            if (!GM_getValue("IKG_DEEL_TOKEN", null)) {
              IkgLog.error(`❌ ${errorMsg} Auto-snatch timed out after ${DEEL_HUNT_TIMEOUT_MS / 1000}s. Leaving the Deel tab open for a manual login.`);
              updateHeaderStatus("❌ Deel login needed", "var(--danger)");

              const alreadyWarned = isDeelHuntCoolingDown();
              GM_setValue("IKG_DEEL_HUNT_FAILED_AT", Date.now());
              if (!alreadyWarned) {
                alert(
                  "Attendance Pro Alert:\n\n" +
                  "Could not retrieve your Deel PTO token automatically.\n" +
                  "A background Deel tab (ikg.deel.team) is left open: log in there once manually and PTO syncs on the next sync."
                );
              }
              resolve(null);
            }
          }, DEEL_HUNT_TIMEOUT_MS);
        });
      };

      const DEEL_APPROVAL_CACHE_KEY = "IKG_DEEL_APPROVAL_CACHE";
      const DEEL_OT_APPROVAL_CACHE_KEY = "IKG_DEEL_OT_APPROVAL_CACHE";
      const DEEL_MAX_APPROVAL_PAGES = 50;

      const fetchDeelApprovalSummaries = async (fetchDeel) => {
        const summaries = [];
        let cursor = null;
        let prevCursor = undefined;
        for (let page = 0; page < DEEL_MAX_APPROVAL_PAGES; page++) {
          const res = await fetchDeel(`approvals/requests/requester${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
          summaries.push(...(res?.data || []));
          prevCursor = cursor;
          cursor = res?.cursor || null;
          if (!cursor || cursor === prevCursor) break;
        }
        return summaries;
      };

      const toCachedApproval = (summary, full) => ({
        id: summary.id,
        updatedAt: summary.updatedAt,
        requestDetails: (full?.details?.requestDetails || []).map((rd) => ({
          id: rd.id,
          description: rd.description || "",
          dailies: (rd.timeOffDailies || []).map((d) => ({ date: String(d.date).slice(0, 10), hours: Number(d.hoursAmount) || 0 })),
        })),
      });

      const fetchDeelOvertimeRequests = async (fetchDeel, otSummaries, todayStr) => {
        try {
          const cache = GM_getValue(DEEL_OT_APPROVAL_CACHE_KEY, {}) || {};
          const results = await IkgWorkRules.mapPool(otSummaries, 3, async (summary) => {
            let detail = cache[summary.id];
            if (!detail || detail.updatedAt !== summary.updatedAt) {
              try {
                detail = await fetchDeel(`approvals/requests/requester/${summary.id}`);
              } catch (e) {
                IkgLog.warn(`Deel OT approval ${summary.id} detail unavailable, falling back to summary`, e?.status ?? e);
                detail = null;
              }
            }
            if (detail) cache[summary.id] = detail;
            const item = IkgWorkRules.toOvertimeItem(summary, detail, todayStr);
            const descLog = (item.description || "").replace(/\s+/g, " ").slice(0, 50);
            IkgLog.info(`[Deel Sync] ${item.date} -> "Overtime" | ${item.hours}h | status: ${item.status} | desc: "${descLog}"`);
            return item;
          });

          results.filter((r) => !r.ok).forEach((r) => IkgLog.error("Error fetching Deel OT item:", r.error));
          const valid = (results || []).filter((r) => r.ok && r.value).map((r) => r.value);
          GM_setValue(DEEL_OT_APPROVAL_CACHE_KEY, cache);
          localStorage.setItem(DEEL_OVERTIME_LIST_KEY, JSON.stringify({ syncedAt: Date.now(), requests: valid }));
          return valid;
        } catch (e) {
          IkgLog.warn("Deel Overtime sync failed; keeping existing snapshot", e?.message || e);
          return null;
        }
      };

      const fetchDeelRequestDetails = async (fetchDeel, preloadedSummaries) => {
        try {
          const raw = preloadedSummaries || (await fetchDeelApprovalSummaries(fetchDeel));
          const summaries = raw.filter((a) => a.domain === "TIME_OFF" && a.status !== "REJECTED");
          const cache = GM_getValue(DEEL_APPROVAL_CACHE_KEY, {}) || {};
          const approvals = await Promise.all(
            summaries.map(async (summary) => {
              const cached = cache[summary.id];
              if (cached && cached.updatedAt === summary.updatedAt) return cached;
              try {
                return toCachedApproval(summary, await fetchDeel(`approvals/requests/requester/${summary.id}`));
              } catch (e) {
                IkgLog.warn(`Deel approval ${summary.id} unavailable`, e?.status ?? e);
                return null;
              }
            }),
          );
          const fetched = approvals.filter(Boolean);
          GM_setValue(DEEL_APPROVAL_CACHE_KEY, Object.fromEntries(fetched.map((a) => [a.id, a])));
          return [...fetched]
            .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
            .reduce((acc, a) => ({ ...acc, ...Object.fromEntries(a.requestDetails.map((rd) => [rd.id, rd])) }), {});
        } catch (e) {
          IkgLog.warn("Deel approvals feed unavailable; PTO windows skipped", e?.status ?? e);
          return {};
        }
      };

      const deelDailyHours = (req, detail, isDayUnit) => {
        const dailies = (detail?.dailies || []).filter((d) => d.hours > 0);
        if (dailies.length) return dailies.map((d) => ({ dateStr: d.date, hours: d.hours }));

        const dates = [];
        const end = new Date(`${req.endDate.substring(0, 10)}T00:00:00`);
        for (const d = new Date(`${req.startDate.substring(0, 10)}T00:00:00`); d <= end; d.setDate(d.getDate() + 1)) {
          dates.push({ dateStr: toYMD(d), isWeekday: d.getDay() !== 0 && d.getDay() !== 6 });
        }
        const weekdays = dates.filter((d) => d.isWeekday);
        const chargedDates = weekdays.length ? weekdays : dates;
        const perDay = (parseFloat(req.amount) || 0) / chargedDates.length;
        return chargedDates.map(({ dateStr }) => ({ dateStr, hours: isDayUnit ? perDay * IkgWorkRules.FULL_PTO_HRS : perDay }));
      };

      const mergeDeelDayNote = (existing, { type, hours, ptoWindows, description, timeOffId }) => {
        const deductedHours = (existing?.deductedHours || 0) + hours;
        const isPTO = deductedHours >= IkgWorkRules.FULL_PTO_HRS;
        return {
          isPTO,
          isPartialPTO: !isPTO && deductedHours > 0,
          type: existing ? `${existing.type} + ${type}` : type,
          deductedHours,
          ptoWindows: [...(existing?.ptoWindows || []), ...ptoWindows],
          rawDescription: [existing?.rawDescription, description].filter(Boolean).join("\n"),
          deelTimeOffIds: [...(existing?.deelTimeOffIds || []), timeOffId],
        };
      };

      const DEEL_SYNCED_STATUSES = new Set(["USED", "APPROVED", "REQUESTED", "PENDING"]);
      const isPendingDeelStatus = (status) => status === "REQUESTED" || status === "PENDING";

      const toDeelPtoList = (timeOffs, detailByTimeOffId) =>
        timeOffs
          .filter((req) => DEEL_SYNCED_STATUSES.has(req.status))
          .map((req) => {
            const unit = req.timeOffType?.policy?.entitlementUnit || "BUSINESS_DAY";
            const detail = detailByTimeOffId[req.id];
            const description = detail?.description || "";
            return {
              id: req.id,
              type: req.timeOffType?.name || "Leave",
              status: req.status,
              unit,
              amount: parseFloat(req.amount) || 0,
              startDate: req.startDate.substring(0, 10),
              endDate: req.endDate.substring(0, 10),
              dates: deelDailyHours(req, detail, unit !== "HOUR"),
              description,
              windows: IkgWorkRules.parsePtoWindows(description),
            };
          });

      const buildDeelDayNotes = (ptoList) => {
        const approved = ptoList.filter((r) => !isPendingDeelStatus(r.status));
        const pending = ptoList.filter((r) => isPendingDeelStatus(r.status));
        const notes = {};
        approved.forEach((r) =>
          r.dates.forEach(({ dateStr, hours }) => {
            notes[dateStr] = mergeDeelDayNote(notes[dateStr], { type: r.type, hours, ptoWindows: r.windows, description: r.description, timeOffId: r.id });
            const windowLog = r.windows.length ? r.windows.map(IkgWorkRules.formatWindow).join(", ") : "none";
            IkgLog.info(`[Deel Sync] ${dateStr} -> "${r.type}" | ${hours}h | windows: ${windowLog} | desc: "${r.description}"`);
          }),
        );
        pending.forEach((r) =>
          r.dates.forEach(({ dateStr, hours }) => {
            const entry = { type: r.type, hours, ptoWindows: r.windows, description: r.description, timeOffId: r.id };
            notes[dateStr] = { ...notes[dateStr], pendingPTO: [...(notes[dateStr]?.pendingPTO || []), entry] };
          }),
        );
        return notes;
      };

      const syncDeelBalances = async (fetchDeel, profileId) => {
        try {
          const payload = await fetchDeel(`time_offs/profile/${profileId}/entitlements`);
          const entitlements = payload?.entitlements || [];
          const targets = IkgWorkRules.pickCarryoverSyncTargets(entitlements, toYMD(new Date()));
          await Promise.all(
            targets.map(async (row) => {
              try {
                const tp = IkgWorkRules.ymdOf(row.trackingPeriod);
                const summary = await fetchDeel(
                  `time_offs/profile/${profileId}/carryover-summary?policyUid=${encodeURIComponent(row.Policy.id)}&trackingPeriod=${encodeURIComponent(tp)}`,
                );
                if (Array.isArray(summary?.allowances)) {
                  row.carryoverSummary = summary.allowances;
                }
              } catch (err) {
                IkgLog.warn(`Carryover summary unavailable for ${row.Policy?.name || row.Policy?.id}`, err?.status ?? err);
              }
            }),
          );
          localStorage.setItem(DEEL_BALANCES_KEY, JSON.stringify({ syncedAt: Date.now(), entitlements }));
        } catch (e) {
          IkgLog.warn("Deel balances unavailable; keeping last synced balances", e?.status ?? e);
        }
      };

      let deelNeedsCookies = false;
      const fetchAndParseDeelPTO = async (isRetry = false) => {
        const token = await ensureDeelToken();
        if (!token) {
          IkgLog.error("❌ Skipping Deel PTO Sync: No valid Deel Auth Token available.");
          return null;
        }

        const requestDeel = (path, withCookies) =>
          new Promise((resolve, reject) => {
            gmRequest("deel", `${path.split("?")[0]}${withCookies ? " (cookies)" : ""}`, {
              method: "GET",
              url: `https://ikg.deel.team/deelapi/${path}`,
              ...(withCookies ? { withCredentials: true } : { anonymous: true, fetch: true }),
              headers: {
                Accept: "application/json, text/plain, */*",
                "x-auth-token": token,
                "x-api-version": "2",
                "x-app-host": "ikg.deel.team",
                "x-platform": "web",
                "x-owner": "timeoff-fe",
                Origin: "https://ikg.deel.team",
                Referer: "https://ikg.deel.team/",
              },
              onload: (res) => {
                if (res.status === 401 || res.status === 403)
                  reject({ status: res.status });
                else if (res.status === 200) resolve(JSON.parse(res.responseText));
                else reject({ status: res.status });
              },
              onerror: (err) => reject(err),
            });
          });
        const fetchDeel = async (path) => {
          if (deelNeedsCookies) return requestDeel(path, true);
          try {
            return await requestDeel(path, false);
          } catch (e) {
            if (e?.status !== 401 && e?.status !== 403) throw e;
            deelNeedsCookies = true;
            IkgLog.warn("Deel rejected the token-only request; using the cookie request path this session");
            return requestDeel(path, true);
          }
        };

        try {
          IkgLog.info("Fetching Deel PTO Data natively...");

          let profileId = GM_getValue("IKG_DEEL_PROFILE_ID", null);

          if (!profileId) {
            IkgLog.info("Resolving Time-Off Profile UUID...");
            const timeOffsMe = await fetchDeel("time_offs/me");
            profileId = timeOffsMe?.profile?.id;

            if (!profileId)
              throw new Error("Could not find profile.id in /time_offs/me response.");

            GM_setValue("IKG_DEEL_PROFILE_ID", profileId);
            IkgLog.info(`✅ Resolved Time-Off Profile UUID: ${profileId}`);
          }

          const allSummaries = await fetchDeelApprovalSummaries(fetchDeel);
          const otSummaries = (allSummaries || []).filter((a) => a.domain === "TIME_TRACKING");

          const [toData, detailByTimeOffId, _bal, otList] = await Promise.all([
            fetchDeel(`time_offs/profile/${profileId}/time_off?orderType=DESC&lightweight=true`),
            fetchDeelRequestDetails(fetchDeel, allSummaries),
            syncDeelBalances(fetchDeel, profileId),
            fetchDeelOvertimeRequests(fetchDeel, otSummaries, toYMD(new Date())),
          ]);
          const ptoList = toDeelPtoList(Array.isArray(toData) ? toData : [], detailByTimeOffId);
          const dayNotes = buildDeelDayNotes(ptoList);

          localStorage.setItem(DAY_NOTES_KEY, JSON.stringify(dayNotes));
          localStorage.setItem(DEEL_PTO_LIST_KEY, JSON.stringify({ syncedAt: Date.now(), requests: ptoList }));
          return { dayNotes, otList };
        } catch (e) {
          if (e.status === 401 && !isRetry) {
            IkgLog.warn("Deel Token expired or invalid. Clearing saved token & retrying...");
            GM_setValue("IKG_DEEL_TOKEN", null);
            GM_setValue("IKG_DEEL_PROFILE_ID", null);
            return await fetchAndParseDeelPTO(true);
          }
          IkgLog.error("❌ Deel PTO Sync Failed:", e.status ? `HTTP Status ${e.status}` : e.message || JSON.stringify(e));
          return null;
        }
      };

      // ==========================================
      // 4. CORE LOGIC & STATE (WITH GAS SUPPORT)
      // ==========================================

// --- GAS INJECTION INTERCEPTOR ---
      const injectScript = document.createElement("script");
      injectScript.textContent = `
            (function() {
                const originalFetch = window.fetch;
                window.fetch = async function(...args) {
                    try {
                        let url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
                        let options = args[1] || {};
                        let headersObj = (args[0] && args[0].headers) ? args[0].headers : options.headers;

                        if (url && url.includes('9a2igbhvdb.execute-api.us-west-2.amazonaws.com/attendance')) {
                            let token = null;
                            if (headersObj) {
                                if (headersObj instanceof Headers) token = headersObj.get('authorization') || headersObj.get('Authorization');
                                else { const authKey = Object.keys(headersObj).find(k => k.toLowerCase() === 'authorization'); if (authKey) token = headersObj[authKey]; }
                            }
                            if (token) window.dispatchEvent(new CustomEvent('IKG_Token_Found', { detail: token }));
                        }

                        // Catch Google Script Tokens Aggressively
                        if (url && url.includes('script.google.com') && url.includes('token=')) {
                            const urlObj = new URL(url.startsWith('http') ? url : window.location.origin + url);
                            const gasToken = urlObj.searchParams.get('token');
                            if (gasToken) window.dispatchEvent(new CustomEvent('IKG_GAS_Token_Found', { detail: gasToken }));
                        }
                    } catch (e) {}

                    const response = await originalFetch.apply(this, args);
                    if (response.status === 401) window.dispatchEvent(new CustomEvent('IKG_Session_Death'));
                    return response;
                };

                const originalOpen = XMLHttpRequest.prototype.open;
                XMLHttpRequest.prototype.open = function(method, url, ...rest) {
                    if (typeof url === 'string' && url.includes('script.google.com') && url.includes('token=')) {
                        try {
                            const urlObj = new URL(url.startsWith('http') ? url : window.location.origin + url);
                            const gasToken = urlObj.searchParams.get('token');
                            if (gasToken) window.dispatchEvent(new CustomEvent('IKG_GAS_Token_Found', { detail: gasToken }));
                        } catch(e) {}
                    }
                    return originalOpen.call(this, method, url, ...rest);
                };
            })();
      `;
      document.documentElement.appendChild(injectScript);
      injectScript.remove();

      // 🎯 AUTO-RECOVERY RELOAD ENGINE (Exponential Backoff, Max 10 Attempts)
      const handle401Recovery = () => {
        const MAX_RELOAD_ATTEMPTS = 10;
        let attempts = parseInt(sessionStorage.getItem("IKG_RELOAD_ATTEMPTS") || "0", 10);

        if (attempts < MAX_RELOAD_ATTEMPTS) {
          attempts++;
          sessionStorage.setItem("IKG_RELOAD_ATTEMPTS", attempts.toString());

          // Exponential backoff: 1s, 2s, 4s, 8s, 16s... (capped at 30s)
          const delayMs = Math.min(30000, Math.pow(2, attempts - 1) * 1000);
          IkgLog.warn(`⚠️ HTTP 401 Auth Error! Auto-reloading in ${(delayMs / 1000).toFixed(1)}s (Attempt ${attempts}/${MAX_RELOAD_ATTEMPTS})...`);
          updateHeaderStatus(`🔄 Auth Error: Reloading in ${(delayMs / 1000).toFixed(0)}s (${attempts}/10)...`, "var(--danger)");

          setTimeout(() => {
            window.location.reload();
          }, delayMs);
        } else {
          IkgLog.error(`❌ Reached max reload limit (${MAX_RELOAD_ATTEMPTS}). Reload halted.`);
          updateHeaderStatus("❌ Session Expired: Please re-login", "var(--danger)");
        }
      };

      let gasAuthToken = null;
      const AUTH_TOKEN_WAIT_MS = 20000;
      const AUTH_TOKEN_POLL_MS = 100;
      const waitForAuthToken = () =>
        new Promise((resolve) => {
          const startedAt = Date.now();
          const check = () => {
            if (authToken) return resolve(authToken);
            if (Date.now() - startedAt >= AUTH_TOKEN_WAIT_MS) return resolve(null);
            setTimeout(check, AUTH_TOKEN_POLL_MS);
          };
          check();
        });

      // A captured token may be expired. Only a successful office read resets recovery.
      window.addEventListener("IKG_Token_Found", function (e) {
        if (e.detail && authToken !== e.detail) {
          authToken = e.detail;
          autopilotEnabled = false;
          GM_setValue(ATT_LOGIN_CLICKS_KEY, []);
          IkgLog.info("AWS Token Intercepted.");
        }
      });

      window.addEventListener("IKG_GAS_Token_Found", function(e) {
        if (gasAuthToken !== e.detail) {
          gasAuthToken = e.detail;
          IkgLog.info("✅ Google Apps Script (WFH) Token Intercepted!");
        }
      });

      window.addEventListener("IKG_Session_Death", function () {
        if (authToken) {
          IkgLog.warn("API returned 401. Fast session death detected!");
          authToken = null;
          autopilotEnabled = true;
          handle401Recovery();
        }
      });

      // --- GAS DATA FETCHER (Silent Scraper - Supports ACHNx & AEDo Tokens) ---
  const GAS_TOKEN_MAX_AGE_MS = 12 * 3600 * 1000;
  let gasTokenHunt = null;

  const readGasData = () => {
    try { return JSON.parse(GM_getValue("IKG_GAS_DATA", "null")); } catch (e) { return null; }
  };

  const gasTokenAgeMs = (gasData) => {
    const issuedAt = Number(String(gasData?.token || "").split(":").pop());
    return Number.isFinite(issuedAt) && issuedAt > 1e12 ? Date.now() - issuedAt : null;
  };

  const ensureGasToken = ({ force = false } = {}) => {
    const cached = readGasData();
    const age = gasTokenAgeMs(cached);
    if (!force && cached?.token && (age === null || age < GAS_TOKEN_MAX_AGE_MS)) return Promise.resolve(cached);
    if (!gasTokenHunt) gasTokenHunt = scrapeGasToken().finally(() => { gasTokenHunt = null; });
    return gasTokenHunt;
  };

  const scrapeGasToken = () => {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      IkgLog.info("No active WFH Token. Silently scraping from Google Apps Script HTML...");
      updateHeaderStatus("Securing WFH Token...", "var(--warn)");

      const gasUrl = "https://script.google.com/a/macros/ikigai.team/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/exec";

      gmRequest("wfhToken", "exec page", {
        method: "GET",
        url: gasUrl,
        withCredentials: true, // Applies session cookies automatically
        onload: (res) => {
          if (res.status === 200) {
            // 🎯 UPDATED REGEX: Matches both old ACHNx... and new AEDo... token formats
            const match = res.responseText.match(/((?:ACHNx|AEDo|A[a-zA-Z0-9_\-]{5,})[a-zA-Z0-9_\-]+(?:%3A|:)[0-9]+)/);

            let rawToken = null;
            if (match && match[1]) {
              rawToken = decodeURIComponent(match[1]);
            } else {
              // Fallback: Look for encoded tokens inside callback URLs embedded in script tags
              const fallbackMatch = res.responseText.match(/token=([A-Za-z0-9_\-%]+)/);
              if (fallbackMatch && fallbackMatch[1]) {
                rawToken = decodeURIComponent(fallbackMatch[1]);
              }
            }

            if (rawToken) {
              IkgLog.info(`✅ WFH Token Secured in ${Date.now() - startedAt}ms: ${rawToken.substring(0, 12)}...`);
              const newGasData = {
                token: rawToken,
                callbackUrl: "https://script.google.com/a/ikigai.team/macros/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/callback",
                exp: Date.now() + 3300000 // Valid ~55 mins
              };
              GM_setValue("IKG_GAS_DATA", JSON.stringify(newGasData));
              return resolve(newGasData);
            }
          }

          IkgLog.error(`❌ Failed to extract WFH token. Status: ${res.status}`);
          updateHeaderStatus("❌ WFH Token Error", "var(--danger)");
          resolve(null);
        },
        onerror: (err) => {
          IkgLog.error("❌ Network error fetching WFH token", err);
          resolve(null);
        }
      });
    });
  };

      const GAS_REQUEST_TIMEOUT_MS = 10000;
      let gasTimeoutCount = 0;
      const GAS_DOWN_PAUSE_MS = 60000;
      let gasDownUntil = 0;
      const requestGas = (fnName, args, gasData, attempt = 1) =>
        new Promise((resolve) => {
          const urlWithParams = `${gasData.callbackUrl}?nocache_id=${Math.floor(Math.random() * 1000)}&token=${encodeURIComponent(gasData.token)}`;
          const payload = JSON.stringify([fnName, JSON.stringify(args), null, [0], null, null, 1, 0]);
          gmRequest("wfh", `${fnName} ${args}${attempt > 1 ? " (retry)" : ""}`, {
            method: "POST",
            url: urlWithParams,
            headers: {
              accept: "*/*",
              "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
              origin: "https://script.google.com",
              referer: "https://script.google.com/a/macros/ikigai.team/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/exec",
              "x-same-domain": "1",
            },
            data: `request=${encodeURIComponent(payload)}`,
            withCredentials: true,
            timeout: GAS_REQUEST_TIMEOUT_MS,
            ontimeout: () => resolve({ status: 0, result: null, timedOut: true }),
            onload: (res) => {
              const result = res.status === 200 ? IkgWorkRules.parseGasEnvelope(res.responseText) : null;
              resolve({ status: res.status, result, text: res.responseText || "" });
            },
            onerror: (error) => resolve({ status: 0, result: null, error }),
          });
        });

      const callGasRpc = async (fnName, args, gasData) => {
        if (Date.now() < gasDownUntil) {
          gasTimeoutCount++;
          return null;
        }
        let res = await requestGas(fnName, args, gasData);
        if (res.timedOut) {
          IkgLog.warn(`[GAS] ${fnName} ${args} timed out after ${GAS_REQUEST_TIMEOUT_MS / 1000}s; retrying once`);
          res = await requestGas(fnName, args, gasData, 2);
        }
        if (res.timedOut) {
          gasTimeoutCount++;
          if (Date.now() >= gasDownUntil) IkgLog.error(`[GAS] ${fnName} ${args} timed out twice; pausing WFH calls for ${GAS_DOWN_PAUSE_MS / 1000}s`);
          gasDownUntil = Date.now() + GAS_DOWN_PAUSE_MS;
        }
        else if (res.status === 0) IkgLog.error(`[GAS Network Error] ${fnName} ${args}`, res.error);
        else if (res.status !== 200) IkgLog.error(`[GAS HTTP Error] ${fnName} ${args} returned ${res.status}`);
        else if (res.result === null) IkgLog.warn(`[GAS] Empty/Invalid payload for ${fnName} ${args}:`, res.text.substring(0, 100));
        return res.result;
      };

      const fetchGasRecords = async (dateStr, gasData) => {
        const records = await callGasRpc("getRecordsByDate", [dateStr], gasData);
        if (records?.length) IkgLog.debug(`[GAS] ${dateStr} returned ${records.length} punches.`);
        return records;
      };

      const fetchGasRequests = (month, gasData) => callGasRpc("getMyRequests", [month], gasData);

      // ==========================================
      // 5. REACTIVE FOREGROUND AUTOMATION
      // ==========================================
      let hasClickedFetch = false;

      const attemptAppClick = () => {
        if (!autopilotEnabled) return false;
        const buttons = Array.from(document.querySelectorAll("button"));
        const loginBtn = buttons.find((b) =>
          (b.innerText || "").toUpperCase().includes("SIGN IN WITH GOOGLE"),
        );

        if (loginBtn && loginBtn.offsetParent !== null) return tryAttendanceAutoLogin(loginBtn);

        if (!authToken && !hasClickedFetch) {
          const fetchBtn = buttons.find((b) =>
            (b.innerText || "").toUpperCase().includes("FETCH"),
          );
          if (fetchBtn && fetchBtn.offsetParent !== null) {
            hasClickedFetch = true;
            fetchBtn.click();
            setTimeout(() => {
              hasClickedFetch = false;
            }, 3000);
            return true;
          }
        }
        return false;
      };

      const initAppAutopilot = () => {
        if (attemptAppClick()) return;
        const obs = new MutationObserver(() => {
          if (!autopilotEnabled) obs.disconnect();
          else attemptAppClick();
        });
        obs.observe(document.body, { childList: true, subtree: true });
      };

      document.addEventListener(
        "click",
        (e) => {
          const target = e.target.closest ? e.target : e.target.parentElement;
          if (!target) return;
          if (
            autopilotPrefs().attendance &&
            (target.innerText || "").toUpperCase().includes("SIGN IN WITH GOOGLE")
          ) {
            GM_setValue("IKG_SSO_TRIGGERED", Date.now());
          }
        },
        true,
      );

      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initAppAutopilot);
      } else {
        initAppAutopilot();
      }

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          IkgLog.debug("Tab regained focus. Validating sessions...");

          // If dates were updated while in background, refresh UI instantly upon returning
          if (window.ikgUpdatedDates && window.ikgUpdatedDates.size > 0) {
            renderCalendar();
          }
          attemptAppClick();

          if (!GM_getValue("IKG_DEEL_TOKEN", null) && autopilotPrefs().deel && !deelHunt && !isDeelHuntCoolingDown()) {
            IkgLog.info("Missing Deel token on focus. Snatching silently...");
            ensureDeelToken();
          }
        }
      });

        // 🎯 MASTER BLOCKING HOLIDAY LOCK (Normalized YYYY-MM-DD Map)
      const ensureHolidaysSecured = (year) => {
        const key = `IKG_HOLIDAYS_${year}`;
        const cached = localStorage.getItem(key);

        const isCacheHealthy = (str) => {
          if (!str) return false;
          try {
            const obj = JSON.parse(str);
            const sampleKey = Object.keys(obj)[0];
            return sampleKey && sampleKey.includes('-') && Object.keys(obj).length > 0;
          } catch(e) { return false; }
        };

        if (isCacheHealthy(cached)) return Promise.resolve();

        return new Promise((resolve, reject) => {
          updateHeaderStatus(`Securing ${year} Holidays...`, 'var(--warn)');
          gmRequest("holidays", String(year), {
            method: "GET",
            url: `https://cdn.jsdelivr.net/gh/ruyut/TaiwanCalendar/data/${year}.json`,
            timeout: 10000,
            onload: (res) => {
              if (res.status === 200) {
                try {
                  const list = JSON.parse(res.responseText);
                  const map = {};
                  list.forEach(d => {
                    if (!d.date) return;
                    const rawD = String(d.date);
                    let isoDate = rawD;
                    if (rawD.length === 8 && !rawD.includes('-')) {
                      isoDate = `${rawD.slice(0,4)}-${rawD.slice(4,6)}-${rawD.slice(6,8)}`;
                    }
                    if (d.isHoliday) {
                      map[isoDate] = d.description || "國定假日";
                    }
                  });
                  map[`${year}-05-01`] = "勞動節";
                  localStorage.setItem(key, JSON.stringify(map));
                  updateHeaderStatus('✅ Synced', 'var(--success)');
                  resolve();
                } catch(e) { reject("Malformed JSON from CDN"); }
              } else { reject(`HTTP ${res.status}`); }
            },
            ontimeout: () => reject("CDN Timeout"),
            onerror: () => reject("Network Failure")
          });
        });
      };

    const SPECIAL_DAYS_URL = "https://gist.githubusercontent.com/ikigai-jonas-n/b16c14c7de8b95114e7d0450914fb972/raw/IKG-special-days.json";
    const SPECIAL_DAYS_KEY = "IKG_SPECIAL_DAYS";
    const SPECIAL_DAYS_TTL_MS = 6 * 3600 * 1000;
    const EMPTY_SPECIAL_DAYS = Object.freeze({ fetchedAt: 0, events: [], rejected: [] });

    const readSpecialDays = () => {
      try {
        return JSON.parse(localStorage.getItem(SPECIAL_DAYS_KEY) || "null") || EMPTY_SPECIAL_DAYS;
      } catch (e) {
        return EMPTY_SPECIAL_DAYS;
      }
    };
    const groupEventsByDate = (events) =>
      (events || []).reduce((acc, e) => acc.set(e.date, [...(acc.get(e.date) || []), e]), new Map());

    const SPECIAL_DAYS_TIMEOUT_MS = 10000;
    const fetchTextViaPage = async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SPECIAL_DAYS_TIMEOUT_MS);
      try {
        const res = await window.fetch(url, { signal: controller.signal, credentials: "omit" });
        return { status: res.status, text: await res.text() };
      } finally {
        clearTimeout(timer);
      }
    };
    const fetchTextViaGm = (url) =>
      new Promise((resolve, reject) => {
        gmRequest("specialDays", "gist (fallback)", {
          method: "GET",
          url,
          timeout: SPECIAL_DAYS_TIMEOUT_MS,
          onload: (res) => resolve({ status: res.status, text: res.responseText }),
          ontimeout: () => reject(new Error("timeout")),
          onerror: () => reject(new Error("network")),
        });
      });

    const syncSpecialDays = async ({ force = false } = {}) => {
      if (!SPECIAL_DAYS_URL) return false;
      if (!force && Date.now() - readSpecialDays().fetchedAt < SPECIAL_DAYS_TTL_MS) return false;
      const url = `${SPECIAL_DAYS_URL}?t=${Math.floor(Date.now() / 3600000)}`;
      const keepLastGood = (why) => {
        IkgLog.warn(`Special days unavailable (${why}); keeping last synced copy`);
        return false;
      };
      let res;
      try {
        res = await fetchTextViaPage(url);
      } catch (pageError) {
        try {
          res = await fetchTextViaGm(url);
        } catch (gmError) {
          return keepLastGood(gmError.message);
        }
      }
      if (res.status !== 200) return keepLastGood(`HTTP ${res.status}`);
      const parsed = IkgWorkRules.parseSpecialDays(res.text);
      if (!parsed) return keepLastGood("invalid file");
      if (parsed.rejected.length) IkgLog.warn("Special days: rejected entries", parsed.rejected);
      localStorage.setItem(SPECIAL_DAYS_KEY, JSON.stringify({ fetchedAt: Date.now(), ...parsed }));
      return true;
    };

    // 🎯 DDD REPOSITORY: Optimized Single-Read Snapshot
    const SHIFT_HISTORY_MONTHS = 6;
    const IKG_DataStore = {
      buildSnapshot: function() {
        const d = new Date();
        const y = d.getFullYear();
        // Read holiday JSON once per snapshot build
        const currentHolidays = JSON.parse(localStorage.getItem(`IKG_HOLIDAYS_${y}`) || "{}");

        return {
          cache: JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"),
          pto: JSON.parse(localStorage.getItem(DAY_NOTES_KEY) || "{}"),
          overrides: JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}"),
          settings: getSettings(),
          holidays: currentHolidays,
          holidaysByYear: new Map([[String(y), currentHolidays]]),
          shiftByMonth: new Map(),
          eventsByDate: groupEventsByDate(readSpecialDays().events),
          firstDataDate: null,
        };
      },
      firstDataDateOf: function(snapshot) {
        if (snapshot.firstDataDate === null) {
          snapshot.firstDataDate = Object.keys(snapshot.cache).filter((d) => snapshot.cache[d]).sort()[0] || "";
        }
        return snapshot.firstDataDate;
      },
      holidaysFor: function(dateStr, snapshot) {
        const year = dateStr.slice(0, 4);
        if (!snapshot.holidaysByYear.has(year)) {
          snapshot.holidaysByYear.set(year, JSON.parse(localStorage.getItem(`IKG_HOLIDAYS_${year}`) || "{}"));
        }
        return snapshot.holidaysByYear.get(year);
      },
      checkInHoursOf: function(month, snapshot) {
        return Object.keys(snapshot.cache)
          .filter((d) => d.startsWith(month) && snapshot.cache[d]?.startTime && !snapshot.pto[d]?.isPTO)
          .map((d) => {
            const t = new Date(snapshot.cache[d].startTime);
            return t.getHours() + t.getMinutes() / 60;
          });
      },
      shiftFor: function(dateStr, snapshot) {
        const month = dateStr.slice(0, 7);
        if (!snapshot.shiftByMonth.has(month)) {
          const [y, m] = month.split("-").map(Number);
          const monthsNewestFirst = Array.from({ length: SHIFT_HISTORY_MONTHS + 1 }, (_, back) => toYMD(new Date(y, m - 1 - back, 1)).slice(0, 7));
          const history = monthsNewestFirst.map((mm) => IKG_DataStore.checkInHoursOf(mm, snapshot));
          snapshot.shiftByMonth.set(month, IkgWorkRules.resolveShiftFromHistory(history, snapshot.settings.manualShift));
        }
        return snapshot.shiftByMonth.get(month);
      },
      getDayContext: function(dateStr, snapshot) {
        return {
          dateStr,
          record: snapshot.cache[dateStr],
          note: snapshot.pto[dateStr],
          override: snapshot.overrides[dateStr],
          settings: snapshot.settings,
          holidays: IKG_DataStore.holidaysFor(dateStr, snapshot),
          shift: IKG_DataStore.shiftFor(dateStr, snapshot),
          events: snapshot.eventsByDate.get(dateStr) || [],
          firstDataDate: IKG_DataStore.firstDataDateOf(snapshot) || null
        };
      }
    };

  const loggedSchedules = new Set();
  const logScheduleOnce = (dateStr, schedule, ptoHrs) => {
    const key = `${dateStr}|${schedule.mode}|${schedule.span}|${ptoHrs}|${schedule.eventCredit}`;
    if (loggedSchedules.has(key)) return;
    loggedSchedules.add(key);
    const windows = schedule.windows.map(IkgWorkRules.formatWindow).join(", ") || "none";
    IkgLog.info(`[Target Engine] ${dateStr} ${schedule.mode} | pto ${ptoHrs}h | windows ${windows} | span ${schedule.span}h | credit ${schedule.ptoCredit}h (event ${schedule.eventCredit}h)`);
    if (schedule.hoursMismatch) IkgLog.warn(`[Target Engine] ${dateStr} PTO window ${windows} does not match Deel ${ptoHrs}h`);
  };

  const summarizePendingPTO = (entries) => {
    if (!entries?.length) return null;
    return {
      hours: safeFloat(entries.reduce((sum, e) => sum + (e.hours || 0), 0)),
      type: [...new Set(entries.map((e) => e.type))].join(" + "),
      windowLabel: entries.flatMap((e) => e.ptoWindows || []).map(IkgWorkRules.formatWindow).join(", "),
      description: entries.map((e) => e.description).filter(Boolean).join("\n"),
    };
  };

  const decimalHourOf = (ms) => {
    const t = new Date(ms);
    return t.getHours() + t.getMinutes() / 60 + t.getSeconds() / 3600;
  };

  const NO_PUNCTUALITY_FLAGS = Object.freeze({ late: null, early: null });
  const PUNCTUALITY_TONE = Object.freeze({ label: "deficit" });
  const evaluateDay = (ctx) => {
    const { dateStr, record, note, override, settings, holidays, shift, events = [], firstDataDate = null } = ctx;
    let ptoHrs = note ? (parseFloat(note.deductedHours) || 0) : 0;
    const ptoType = note && (note.isPTO || ptoHrs > 0) ? (note.type || 'PTO') : '';

    const isFullPTO = !!(note && note.isPTO) || ptoHrs >= IkgWorkRules.FULL_PTO_HRS;
    const isPartialPTO = !isFullPTO && ptoHrs > 0;
    if (isFullPTO) ptoHrs = IkgWorkRules.GROSS_SHIFT_HRS;

    const isIgnored = settings.useManualOverrides !== false && !!(override && override.isIgnored);
    const isWFH = !!(record && record.isWFH);

    let effStart = record?.startTime ? new Date(record.startTime).getTime() : null;
    let effEnd = record?.endTime ? new Date(record.endTime).getTime() : null;

    let rawActualHrs = (effStart && effEnd)
      ? safeFloat((effEnd - effStart) / 3600000)
      : ((record && record.workHours) ? parseFloat(record.workHours) : 0);

    const isWfhExcluded = isWFH && settings.includeWfhInHours === false;
    let actualHrs = isWfhExcluded ? 0 : rawActualHrs;

    // Strict Spoofed Check: Only true when explicit manual times exist
    let isSpoofed = false;
    if (settings.useManualOverrides !== false && override && (override.manualIn || override.manualOut)) {
      const [y, m, d] = dateStr.split('-');
      let effStartD = override.manualIn ? new Date(y, parseInt(m, 10)-1, d, ...override.manualIn.split(':')) : (effStart ? new Date(effStart) : null);
      let effEndD = override.manualOut ? new Date(y, parseInt(m, 10)-1, d, ...override.manualOut.split(':')) : (effEnd ? new Date(effEnd) : null);

      if (effStartD && effEndD) {
        actualHrs = Math.max(0, (effEndD - effStartD) / 3600000);
        effStart = effStartD.getTime();
        effEnd = effEndD.getTime();
        isSpoofed = true;
      }
      else if (effStartD) {
        actualHrs = 0;
        effStart = effStartD.getTime();
        effEnd = null;
        isSpoofed = true;
      }
    }

    const [y, m, d] = dateStr.split('-');
    const dObj = new Date(parseInt(y, 10), parseInt(m, 10)-1, parseInt(d, 10));
    const isPublicHoliday = !!(holidays && holidays[dateStr]);
    const holidayName = isPublicHoliday ? holidays[dateStr] : '';
    const isWeekend = dObj.getDay() === 0 || dObj.getDay() === 6;
    const isRestDay = isWeekend || isPublicHoliday;

    const nowReal = new Date();
    const todayD = new Date(nowReal.getFullYear(), nowReal.getMonth(), nowReal.getDate());
    const todayStr = toYMD(nowReal);
    const isToday = dateStr === todayStr;
    const isFuture = dObj > todayD;

    const yesterdayD = new Date(todayD);
    yesterdayD.setDate(yesterdayD.getDate() - 1);

    const isYesterdayGrace = (dateStr === toYMD(yesterdayD)) && (nowReal.getHours() < 18);

    const eventWindows = isRestDay ? [] : IkgWorkRules.eventWindowsFor(events, shift);
    const schedule = IkgWorkRules.computeDaySchedule({ shift, ptoWindows: note?.ptoWindows || [], ptoHrs, isFullPTO, eventWindows });
    if (ptoHrs > 0 || schedule.eventCredit > 0) logScheduleOnce(dateStr, schedule, ptoHrs);

    let targetHrs = 0;
    let ptoCredit = 0;
    let isWorkingDay = false;
    const hasNoPunches = !effStart && !effEnd && actualHrs === 0;

    if (isWfhExcluded || (hasNoPunches && ptoHrs === 0)) {
      isWorkingDay = false;
    } else if (!isRestDay || ptoHrs > 0) {
      targetHrs = schedule.span;
      ptoCredit = isFullPTO ? schedule.ptoCredit : Math.min(schedule.ptoCredit, ptoHrs > 0 ? ptoHrs : schedule.ptoCredit);
      if (dObj <= todayD) isWorkingDay = true;
    } else if (isRestDay && actualHrs > 0) {
      isWorkingDay = true;
    }

    const inHour = effStart ? decimalHourOf(effStart) : null;
    const outHour = effEnd ? decimalHourOf(effEnd) : null;
    const uncountedHrs = isFullPTO || isWfhExcluded ? 0 : IkgWorkRules.uncountedPunchHrs({ schedule, shift, inHour, outHour });
    if (uncountedHrs > 0) actualHrs = safeFloat(Math.max(0, actualHrs - uncountedHrs));
    const leaveWorkedHrs = isFullPTO || isWfhExcluded ? 0 : IkgWorkRules.leaveWorkedHrs({ schedule, shift, inHour, outHour });
    const workedInEventHrs = Math.min(schedule.eventCredit, IkgWorkRules.eventOverlapHrs(eventWindows, inHour, outHour));
    const baselineHrs = targetHrs + ptoCredit;
    const effectiveHrs = isFullPTO ? IkgWorkRules.GROSS_SHIFT_HRS : safeFloat(Math.max(0, actualHrs - workedInEventHrs) + ptoCredit);
    const eventJudgement = isRestDay || isFullPTO || isWfhExcluded ? null : IkgWorkRules.judgeEventDay({ events, shift, schedule, inHour, outHour });
    const isEventDay = !!eventJudgement?.isEventDay;
    const eventVerdict = isEventDay ? eventJudgement.verdict : null;
    const flexHrs = (isWorkingDay && !isToday && !isYesterdayGrace && !isIgnored && !isEventDay)
      ? safeFloat(effectiveHrs - baselineHrs)
      : 0;

    const grade = isWfhExcluded ? { label: "wfh-excluded" }
      : isEventDay && !isToday ? { label: "event" }
      : IkgWorkRules.gradeDay({ effectiveHrs, baselineHrs, isToday, isYesterdayGrace });
    const pendingPTO = summarizePendingPTO(note?.pendingPTO);
    const isPastWorkday = !isRestDay && !isToday && !isFuture && !isYesterdayGrace && !!firstDataDate && dateStr >= firstDataDate;
    const needsReason = isPastWorkday && !isIgnored && !isWfhExcluded && !isFullPTO && schedule.mode !== "event-full"
      && (isEventDay ? eventVerdict !== "pass" : grade.label === "deficit" || (hasNoPunches && ptoHrs === 0));
    const shortfall = needsReason
      ? IkgWorkRules.explainShortfall({
          isSynced: record !== undefined, inHour, outHour, corrections: record?.corrections || [], pendingPTO,
          schedule, shift, events, shortByHrs: Math.max(0, baselineHrs - effectiveHrs), eventVerdict,
        })
      : null;

    const hasPunctualityRules = !isRestDay && !isFullPTO && !isIgnored && !isWfhExcluded && !isFuture;
    const punctuality = hasPunctualityRules
      ? IkgWorkRules.punctualityFlags({ schedule, inHour, outHour, eventChecks: eventJudgement?.checks ?? null, isClockOutPending: isToday || isYesterdayGrace })
      : NO_PUNCTUALITY_FLAGS;

    let dayStatus = grade.label;
    if (isPublicHoliday && hasNoPunches) {
      dayStatus = 'holiday';
    } else if (isWeekend && hasNoPunches) {
      dayStatus = 'weekend-empty';
    }

    return {
      isFullPTO, isPartialPTO, ptoHrs, ptoType, isIgnored, isWFH,
      actualHrs, effStart, effEnd, effectiveHrs, targetHrs, ptoCredit, baselineHrs, flexHrs,
      isWorkingDay, isPublicHoliday, holidayName, status: dayStatus, grade,
      isGoalMet: isEventDay && !isToday ? eventVerdict === "pass" : IkgWorkRules.isGoalMet(effectiveHrs),
      isEventDay, eventVerdict, eventChecks: eventJudgement?.checks ?? null, isWeekend, isRestDay, isToday, dateStr,
      shift, schedule,
      ptoWindowLabel: schedule.windows.map(IkgWorkRules.formatWindow).join(", "),
      ptoDescription: note?.rawDescription || "",
      isFuture,
      plannedWindow: (isPartialPTO || schedule.eventCredit > 0) && schedule.earliestCheckin != null ? { start: schedule.earliestCheckin, end: schedule.earliestCheckout } : null,
      pendingPTO,
      events,
      eventCredit: isWorkingDay ? schedule.eventCredit : 0,
      eventLabel: events.map((e) => e.name).join(" + "),
      isWfhExcluded, rawActualHrs,
      shortfall,
      punctuality,
      toneGrade: punctuality.late || punctuality.early ? PUNCTUALITY_TONE : grade,
      uncountedHrs,
      leaveWorkedHrs,
      punchSources: {
        in: isSpoofed && override?.manualIn ? null : record?.punchSources?.in ?? null,
        out: isSpoofed && override?.manualOut ? null : record?.punchSources?.out ?? null,
      },
      corrections: record?.corrections || [],
      isCorrected: (record?.corrections || []).length > 0,
      isSpoofed, isYesterdayGrace
    };
  };

  const GAS_SCHEMA_VER = 2;
  const toMs = (t) => (t ? new Date(t).getTime() : null);

  const gasTimeToMs = (dateStr, kind, time) => {
    const [y, m, d] = dateStr.split("-").map(Number);
    const [hh, mm, ss] = time.split(":").map(Number);
    const hours = kind === "out" && hh >= 1 && hh < 12 ? hh + 12 : hh;
    return new Date(y, m - 1, d, hours, mm, ss).getTime();
  };

  const isResolvedPunchRecord = (rec) => rec.gasSchemaVer === GAS_SCHEMA_VER || (!rec.gasSynced && !rec.isWFH);

  const withResolvedPunches = (dateStr, rec) => {
    const punches = (rec.gasPunches || []).map((p) => ({ ...p, atMs: gasTimeToMs(dateStr, p.kind, p.time) }));
    const r = IkgWorkRules.resolvePunches({ officeIn: rec.officeIn ?? null, officeOut: rec.officeOut ?? null }, punches);
    const hasBoth = r.startMs && r.endMs && r.endMs > r.startMs;
    return {
      ...rec,
      startTime: r.startMs,
      endTime: r.endMs,
      workHours: hasBoth ? safeFloat((r.endMs - r.startMs) / 3600000) : rec.officeWorkHours ?? 0,
      punchSources: r.punchSources,
      isWFH: r.isWFH,
      corrections: r.corrections,
    };
  };

  const legacyOfficePunches = (dateStr, rec, gasPunches) => {
    const gasMs = new Set(gasPunches.map((p) => gasTimeToMs(dateStr, p.kind, p.time)));
    const officeOnly = (t) => (toMs(t) && !gasMs.has(toMs(t)) ? toMs(t) : null);
    return { officeIn: officeOnly(rec.startTime), officeOut: officeOnly(rec.endTime) };
  };

  const mergeLegacyPunches = (existing, newRec, office) => {
    const starts = [toMs(existing.startTime), office.officeIn].filter(Boolean);
    const ends = [toMs(existing.endTime), office.officeOut].filter(Boolean);
    const startTime = starts.length ? Math.min(...starts) : null;
    const endTime = ends.length ? Math.max(...ends) : null;
    return {
      ...existing, ...newRec, ...office, startTime, endTime,
      workHours: startTime && endTime ? safeFloat((endTime - startTime) / 3600000) : office.officeWorkHours,
      isWFH: !!existing.isWFH,
      gasSynced: !!existing.gasSynced,
    };
  };

  const fillCacheGaps = (startStr, endStr, records, cache) => {
    const recordMap = {};
    records.forEach((r) => (recordMap[r.PK] = r));
    let curr = new Date(startStr + "T12:00");
    const end = new Date(endStr + "T12:00");

    while (curr <= end) {
      const dStr = toYMD(curr);
      const existing = cache[dStr] || {};
      const newRec = recordMap[dStr];

      if (newRec) {
        const office = {
          officeIn: toMs(newRec.startTime),
          officeOut: toMs(newRec.endTime),
          officeWorkHours: parseFloat(newRec.workHours) || 0,
        };
        const merged = isResolvedPunchRecord(existing)
          ? withResolvedPunches(dStr, { ...existing, ...newRec, ...office })
          : mergeLegacyPunches(existing, newRec, office);

        if (toMs(existing.startTime) !== toMs(merged.startTime) || toMs(existing.endTime) !== toMs(merged.endTime)) {
          if (!window.ikgUpdatedDates) window.ikgUpdatedDates = new Set();
          window.ikgUpdatedDates.add(dStr);
        }
        cache[dStr] = merged;
      } else if (existing && Object.keys(existing).length > 0) {
        cache[dStr] = existing;
      } else {
        cache[dStr] = null;
      }

      curr.setDate(curr.getDate() + 1);
    }
  };

  // Calendar arithmetic uses the dashboard's local date, including across DST.
  const officeDate = (time, offset = 0) => {
    const day = new Date(time);
    day.setDate(day.getDate() + offset);
    return toYMD(day);
  };
  const shortOfficePair = (record) => {
    const first = record?.officeIn ?? (!record?.isWFH && record?.startTime);
    const last = record?.officeOut ?? (!record?.isWFH && record?.endTime);
    return !!(first && last && last - first < 60000);
  };

  // A date is acknowledged only after its office result is saved. Older versions
  // recorded attempts for all providers together, so never import that timestamp.
  const officePlan = (now, checks, cache, workingDays = 0) => {
    const batches = [];
    let remaining = workingDays, batch = [];
    for (let age = 0; age <= ATTENDANCE_API_WINDOW_DAYS; age++) {
      const day = officeDate(now, -age);
      const force = remaining > 0;
      if (age && ![0, 6].includes(new Date(day + "T12:00").getDay())) remaining--;
      const record = cache[day];
      const suspect = shortOfficePair(record) || (!!record?.officeIn !== !!record?.officeOut);
      const ttl = age === 0 ? 300000 : age <= 30 || suspect ? 86400000 : 7 * 86400000;
      const checked = checks[day];
      const due = force || record === undefined || !Number.isFinite(checked) || checked > now ||
        now - checked >= ttl || (age > 0 && officeDate(checked) <= day);
      if (due) batch.unshift(day);
      if (!due || batch.length === 14 || age === ATTENDANCE_API_WINDOW_DAYS) {
        if (batch.length) batches.push(batch);
        batch = [];
      }
    }
    const priority = b => b.includes(officeDate(now)) ? 0 : b.some(d => shortOfficePair(cache[d])) ? 1 : 2;
    return batches.sort((a, b) => priority(a) - priority(b));
  };

  const readOfficeRange = async (request, url, token, timeout = 7500) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await request(url, {
        method: "GET", cache: "no-store", signal: controller.signal,
        headers: { accept: "application/json", authorization: token },
      });
      if (!response.ok) throw new Error("Office HTTP " + response.status);
      const data = await response.json();
      if (!Array.isArray(data?.records) || data.error || data.nextToken || data.LastEvaluatedKey || data.hasMore) {
        throw new Error("Incomplete office response");
      }
      return data.records;
    } finally {
      clearTimeout(timer);
    }
  };

  const officeMerge = (previous, lastChecks, dates, rows, started) => {
    const cache = { ...previous }, checks = { ...lastChecks }, missing = [];
    const records = new Map();
    for (const row of rows) {
      if (!row || typeof row.PK !== "string") throw new Error("Invalid office date");
      if (!dates.includes(row.PK)) continue; // service may include the upper bound
      const validTime = t => t == null || ((typeof t === "number" || typeof t === "string") && toMs(t) > 0);
      if (records.has(row.PK) || !validTime(row.startTime) || !validTime(row.endTime) ||
          (!row.startTime && !row.endTime) || (row.startTime && row.endTime && toMs(row.endTime) < toMs(row.startTime))) {
        throw new Error("Invalid or duplicate office record");
      }
      records.set(row.PK, row);
    }
    for (const day of dates) {
      if (checks[day] > started) continue;
      const prior = cache[day], row = records.get(day);
      const office = prior?.officeIn !== undefined || prior?.officeOut !== undefined ? prior :
        legacyOfficePunches(day, prior || {}, prior?.gasPunches || []);
      if ((office.officeIn && !row?.startTime) || (office.officeOut && !row?.endTime) ||
          (prior?.SK && row?.SK && prior.SK !== row.SK)) {
        missing.push(day);
        delete checks[day];
        continue;
      }
      if (row) {
        // Only import office fields. HR Portal punches and overrides have different owners.
        const { PK, SK, ttl, workMinutes, startTime, endTime, workHours } = row;
        const clean = { PK, startTime, endTime, workHours };
        if (SK != null) clean.SK = SK;
        if (ttl != null) clean.ttl = ttl;
        if (workMinutes != null) clean.workMinutes = workMinutes;
        fillCacheGaps(day, day, [clean], cache);
      } else if (prior === undefined) cache[day] = null;
      checks[day] = started;
    }
    return { cache, checks, missing };
  };

      const TONE_COLORS = Object.freeze({
        none: "var(--text-muted)",
        "today-active": "#F59E0B",
        "yesterday-grace": "var(--text-muted)",
        deficit: "#EF4444",
        acceptable: "#84CC16",
        surplus: "#10B981",
        overachiever: "#059669",
        "wfh-excluded": "var(--text-muted)",
        event: "var(--primary)",
      });
      const toneColor = (grade) => TONE_COLORS[grade?.label] || TONE_COLORS.none;
      const goalColor = (isGoalMet) => (isGoalMet ? "var(--success)" : "var(--danger)");
      const escapeAttr = (text) =>
        String(text).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

      // @@application-links:start
      // Navigate to the official portals; do not guess undocumented form paths.
      const HR_PORTAL_URL = "https://script.google.com/a/macros/ikigai.team/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/exec";
      const DEEL_PORTAL_URL = "https://ikg.deel.team/";
      const APPLICATION_LINKS = Object.freeze({
        missed: Object.freeze({ url: HR_PORTAL_URL, label: "Missed Clock In / Out Request", detail: "HR Portal · submit the time with proof" }),
        shift: Object.freeze({ url: HR_PORTAL_URL, label: "Shift Change Request", detail: "HR Portal · from the 1st of next month" }),
        leave: Object.freeze({ url: DEEL_PORTAL_URL, label: "Apply for leave on Deel", detail: "Deel · Time Off" }),
      });

      const applicationLinkHtml = (key, { label, showDetail = false } = {}) => {
        if (!Object.hasOwn(APPLICATION_LINKS, key)) return "";
        const link = APPLICATION_LINKS[key];
        return `<a class="ikg-application-link${showDetail ? " ikg-application-link--row" : ""}" href="${escapeAttr(link.url)}" target="_blank" rel="noopener noreferrer"><span>${escapeAttr(label || link.label)}${showDetail ? `<small>${escapeAttr(link.detail)}</small>` : ""}</span><span aria-hidden="true">↗</span></a>`;
      };

      const applicationLinksForReason = (code) => {
        switch (code) {
          case "missing-in":
          case "missing-out":
          case "fix-rejected":
            return ["missed"];
          case "no-punches":
            return ["missed", "leave"];
          case "left-early":
            return ["leave"];
          default:
            return [];
        }
      };

      const shortfallActionHtml = (reason) => {
        const links = applicationLinksForReason(reason?.code)
          .map((key) => applicationLinkHtml(key, { label: reason.code === "left-early" && key === "leave" ? "Apply for partial leave (if needed)" : undefined }))
          .join("");
        if (links) return `<div class="ikg-application-actions">${links}</div>`;
        return reason?.action ? `<span class="ikg-miss-action">→ ${escapeAttr(reason.action)}</span>` : "";
      };

      const applicationCardHtml = () => `
        <nav class="ikg-card ikg-application-card" aria-label="Quick Applications">
          <div class="ikg-card-title">Quick Applications</div>
          ${["missed", "shift", "leave"].map((key) => applicationLinkHtml(key, { showDetail: true })).join("")}
        </nav>`;
      // @@application-links:end
      const ptoTooltip = (evalDay, hoursLabel) =>
        escapeAttr(
          [
            [hoursLabel, evalDay.ptoWindowLabel].filter(Boolean).join(" · "),
            evalDay.ptoDescription,
          ].filter(Boolean).join("\n"),
        );

      const ptoDetailHtml = ({ ptoWindowLabel, ptoDescription }) => {
        if (!ptoWindowLabel && !ptoDescription) return "";
        const windowHtml = ptoWindowLabel ? `<div style="font-weight:700;">🕒 ${escapeAttr(ptoWindowLabel)}</div>` : "";
        const descHtml = ptoDescription ? `<div style="opacity:0.85;">${escapeAttr(ptoDescription)}</div>` : "";
        return `<div style="grid-column: 1 / -1; color:var(--pto); font-size:11px; white-space:normal; max-width:240px; margin-top:2px;">${windowHtml}${descHtml}</div>`;
      };

      const ptoCreditNote = ({ ptoHrs, ptoCredit }) => (ptoCredit !== ptoHrs ? `, credited ${ptoCredit}h` : "");

      const PUNCH_KIND_LABEL = Object.freeze({ in: "clock-in", out: "clock-out" });
      const REVIEW_STATUS_ICON = Object.freeze({ approved: "✅", pending: "⏳", rejected: "❌" });
      const correctionLine = ({ kind, time, status, note }) =>
        `${REVIEW_STATUS_ICON[status] || ""} Forgot ${PUNCH_KIND_LABEL[kind]} → ${time} · ${status}${note ? ` · ${note}` : ""}`;
      const headerPillHtml = (tone, label, tip) =>
        `<div class="ikg-pill ikg-pill--${tone} ikg-fast-tt no-dot" data-title="${escapeAttr(tip)}">${label}</div>`;
      const punchTimeHtml = (kind, display, punchSource) => {
        if (punchSource?.source !== "correction") return `<span>${display}</span>`;
        const cls = punchSource.status === "pending" ? "ikg-punch-pending" : "ikg-punch-fixed";
        const tip = `Forgot ${PUNCH_KIND_LABEL[kind]} request · ${punchSource.status}${punchSource.note ? ` · ${punchSource.note}` : ""}`;
        return `<span class="ikg-fast-tt ${cls}" data-title="${escapeAttr(tip)}">${display}</span>`;
      };
      const correctionPillHtml = (evalDay) =>
        evalDay.isCorrected ? headerPillHtml("fixed", "📝 FIXED", evalDay.corrections.map(correctionLine).join("\n")) : "";

      const ptoShortLabel = (type) => (type ? type.split(" - ")[0] : "PTO");
      const hasNoPunchesYet = (evalDay) => !evalDay.effStart && !evalDay.effEnd && evalDay.actualHrs === 0;
      const partialPtoPillHtml = (evalDay) => {
        if (!evalDay.isPartialPTO) return "";
        const tip = ptoTooltip(evalDay, `${evalDay.ptoType} (+${evalDay.ptoHrs}h)`);
        return `<div class="ikg-pill ikg-pill--pto ikg-fast-tt no-dot" data-title="${tip}">${IkgWorkRules.ptoIconsOf(evalDay.ptoType)} +${IkgWorkRules.formatAmount(evalDay.ptoHrs)}h</div>`;
      };
      const pendingPtoPillHtml = ({ pendingPTO }) => {
        if (!pendingPTO) return "";
        const tip = [`Awaiting approval · ${pendingPTO.type} · ${pendingPTO.hours}h`, pendingPTO.windowLabel, pendingPTO.description, "Not counted until approved"];
        return headerPillHtml("pending", `⏳ ${IkgWorkRules.ptoIconsOf(pendingPTO.type)} ${IkgWorkRules.formatAmount(pendingPTO.hours)}h`, tip.filter(Boolean).join("\n"));
      };
      const fullPtoLabel = (ptoType) => `${IkgWorkRules.ptoIconsOf(ptoType)} ${ptoType.split(" + ").map(ptoShortLabel).join(" + ")}`;

      const calendarVisual = (evalDay) => {
        const marks = [
          evalDay.isPartialPTO ? IkgWorkRules.ptoIconsOf(evalDay.ptoType) : "",
          evalDay.isWFH && !evalDay.isWfhExcluded ? "🏠" : "",
          evalDay.events?.length ? "🎉" : "",
          evalDay.pendingPTO ? "⏳" : "",
          evalDay.leaveWorkedHrs > 0 ? LEAVE_WORKED_ICON : "",
        ].filter(Boolean).join("");
        const base = { marks, ptoShare: evalDay.isPartialPTO ? IkgWorkRules.ptoShareOf(evalDay) : 0, pending: !!evalDay.pendingPTO, muted: false };
        if (evalDay.isIgnored) return { ...base, fill: "var(--border)", muted: true, text: "⚠️" };
        if (evalDay.isWfhExcluded) return { ...base, fill: "var(--bg-elevated)", muted: true, text: "🏠" };
        if (evalDay.isFullPTO) return { ...base, fill: "var(--pto)", ptoShare: 0, marks: "", text: IkgWorkRules.ptoIconsOf(evalDay.ptoType) };
        return { ...base, fill: toneColor(evalDay.toneGrade), text: "" };
      };
      const visualBackground = ({ fill, ptoShare }) => {
        if (!ptoShare) return fill;
        const cut = Math.round((1 - ptoShare) * 100);
        return `linear-gradient(135deg, ${fill} 0 ${cut}%, var(--pto) ${cut}% 100%)`;
      };

      const decToHHMM = (dec) => IkgWorkRules.formatWindow({ start: dec, end: 0 }).split("–")[0];
      const eventRuleText = (e) => {
        if (e.allDay) return "whole day counts as work";
        return [e.clockInFrom !== null ? `clock in from ${decToHHMM(e.clockInFrom)}` : "", e.clockOutFrom !== null ? `clock out from ${decToHHMM(e.clockOutFrom)}` : ""]
          .filter(Boolean).join(" · ");
      };
      const eventTooltip = (evalDay) => {
        const lines = evalDay.events.map((e) => `🎉 ${[e.name, e.time, eventRuleText(e)].filter(Boolean).join(" · ")}`);
        const effect = evalDay.isEventDay
          ? [`Attendance only: ${IkgWorkRules.eventCheckText(evalDay.eventChecks, evalDay.schedule)}`, IkgWorkRules.EVENT_DAY_NOT_COUNTED]
          : [evalDay.eventCredit > 0 ? `Credited ${IkgWorkRules.formatAmount(evalDay.eventCredit)}h as work` : evalDay.isWorkingDay ? "No change to your shift" : ""];
        return [...lines, ...effect].filter(Boolean).join("\n");
      };
      const eventPillLabel = (events) => {
        if (events.some((e) => e.allDay)) return "🎉 all day";
        const release = IkgWorkRules.eventReleaseLabel(events);
        if (release) return `🎉 ${release}`;
        const ins = events.map((e) => e.clockInFrom).filter((t) => t !== null);
        return ins.length ? `🎉 in ${decToHHMM(Math.max(...ins))}` : "🎉";
      };
      const eventPillHtml = (evalDay) =>
        evalDay.events.length ? `<div class="ikg-pill ikg-pill--event ikg-fast-tt no-dot" data-title="${escapeAttr(eventTooltip(evalDay))}">${eventPillLabel(evalDay.events)}</div>` : "";
      const shortfallTip = ({ detail, action }) => escapeAttr([detail, action ? `→ ${action}` : ""].filter(Boolean).join("\n"));
      const PUNCTUALITY_CODES = new Set(["late-in", "left-early"]);
      const punctualityList = ({ punctuality }) => [punctuality?.late, punctuality?.early].filter(Boolean);
      const LEAVE_WORKED_ICON = "👀";
      const leaveWorkedTip = (evalDay) =>
        `${IkgWorkRules.formatAmount(evalDay.leaveWorkedHrs)}h worked inside your leave ${evalDay.ptoWindowLabel} is still counted, on top of the leave credit.\nHR counts it today; that may change, so check before relying on it.`;
      const leaveWorkedBadgeHtml = (evalDay) => evalDay.leaveWorkedHrs > 0
        ? `<span class="ikg-attn-badge ikg-fast-tt no-dot" data-title="${escapeAttr(leaveWorkedTip(evalDay))}">${LEAVE_WORKED_ICON} ${IkgWorkRules.formatAmount(evalDay.leaveWorkedHrs)}h</span>`
        : "";
      const shortfallBadgeHtml = ({ shortfall, punctuality }) => {
        const flags = punctualityList({ punctuality }).map((f) => `<span class="ikg-reason-badge ikg-fast-tt no-dot" data-title="${escapeAttr(f.detail)}">${f.badge}</span>`);
        const showShortfall = shortfall?.badge && !(PUNCTUALITY_CODES.has(shortfall.code) && flags.length);
        return [showShortfall ? `<span class="ikg-reason-badge ikg-fast-tt no-dot" data-title="${shortfallTip(shortfall)}">${shortfall.badge}</span>` : "", ...flags].join("");
      };
      const shortfallCellHtml = ({ shortfall }) =>
        `<div class="ikg-reason-cell ikg-fast-tt no-dot" data-title="${shortfallTip(shortfall)}"><span class="ikg-reason-badge">${shortfall.badge}</span><span>${escapeAttr(shortfall.detail.split(".")[0])}</span></div>`;
      const WFH_EXCLUDED_TIP = "Work From Home · not counted\nSettings → \"Calculate WFH hours\" is off, so this day is left out of hours, target and balance";
      const plannedCellHtml = (evalDay) => {
        const work = IkgWorkRules.formatWindow(evalDay.plannedWindow).replace("–", " → ");
        const tip = [
          evalDay.isEventDay ? `Event day ${work} · attendance only, no hours required` : `Planned work ${work} · ${evalDay.targetHrs}h`,
          evalDay.isPartialPTO ? `PTO ${evalDay.ptoWindowLabel || `${evalDay.ptoHrs}h`}${ptoCreditNote(evalDay)}` : "",
          evalDay.events.length ? eventTooltip(evalDay) : "",
          `Shift ${evalDay.shift.label}`,
        ].filter(Boolean);
        return `
          <div class="ikg-cell-data ikg-planned ikg-fast-tt no-dot" data-title="${escapeAttr(tip.join("\n"))}">
            <div class="ikg-planned-label">PLANNED</div>
            <div class="ikg-planned-times">${work}${evalDay.isEventDay ? "" : `<span> · ${evalDay.targetHrs.toFixed(1)}h</span>`}</div>
          </div>`;
      };

      let chartHoverHandler = null;

      const drawNativeChart = (canvasId, labels, dataItems) => {
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        const parent = canvas.parentElement;

        const rect = parent.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        const dpr = window.devicePixelRatio || 1;
        canvas.style.width = `${rect.width}px`;
        canvas.style.height = `${rect.height}px`;
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        ctx.scale(dpr, dpr);

        const w = rect.width;
        const h = rect.height;
        ctx.clearRect(0, 0, w, h);
        if (dataItems.length === 0) return;

        const padTop = 30,
          padBottom = 50,
          padLeft = 40,
          padRight = 10;
        const chartW = w - padLeft - padRight;
        const chartH = h - padTop - padBottom;

        const maxVal = Math.max(12, ...dataItems.map((d) => d.effectiveHrs)) + 1;

        ctx.fillStyle = "#94A3B8";
        ctx.font = "11px sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        const tickStep = maxVal > 30 ? 10 : 2;
        for (let i = 0; i <= maxVal; i += tickStep) {
          const y = padTop + chartH - (i / maxVal) * chartH;
          ctx.fillText(i, padLeft - 10, y);
          ctx.beginPath();
          ctx.moveTo(padLeft, y);
          ctx.lineTo(padLeft + chartW, y);
          ctx.strokeStyle = "rgba(255,255,255,0.05)";
          ctx.stroke();
        }

        const spacing = chartW / dataItems.length;
        const barW = Math.min(spacing * 0.8, 40);
        const labelEvery = Math.max(1, Math.ceil(18 / spacing));
        ctx.textAlign = "center";

        dataItems.forEach((item, i) => {
          const x = padLeft + i * spacing + spacing / 2;
          const actualBarH = (item.val / maxVal) * chartH;
          const ptoBarH = (item.ptoCredit / maxVal) * chartH;
          const yBase = padTop + chartH;

          if (item.val > 0) {
            ctx.save();
            // 🎯 GHOST RENDERING: Drop opacity to 30% if marked as ignored
            if (item.isIgnored) ctx.globalAlpha = 0.3;

            ctx.fillStyle = item.color;
            ctx.beginPath();
            if (ctx.roundRect)
              ctx.roundRect(
                x - barW / 2,
                yBase - actualBarH,
                barW,
                actualBarH,
                item.ptoCredit === 0 ? [4, 4, 0, 0] : [0, 0, 0, 0],
              );
            else ctx.rect(x - barW / 2, yBase - actualBarH, barW, actualBarH);
            ctx.fill();
            ctx.restore();
          }

          if (item.ptoCredit > 0) {
            ctx.fillStyle = "#8B5CF6";
            ctx.beginPath();
            if (ctx.roundRect)
              ctx.roundRect(
                x - barW / 2,
                yBase - actualBarH - ptoBarH,
                barW,
                ptoBarH,
                [4, 4, 0, 0],
              );
            else
              ctx.rect(x - barW / 2, yBase - actualBarH - ptoBarH, barW, ptoBarH);
            ctx.fill();
          }

          if (item.pending) {
            ctx.save();
            ctx.setLineDash([3, 2]);
            ctx.strokeStyle = "#8B5CF6";
            ctx.strokeRect(x - barW / 2, yBase - Math.max(actualBarH + ptoBarH, 6), barW, Math.max(actualBarH + ptoBarH, 6));
            ctx.restore();
          }

          const totalVal = item.effectiveHrs;
          if (totalVal > 0 && spacing >= 24) {
            ctx.fillStyle = item.isIgnored ? "rgba(255,255,255,0.4)" : "rgba(255,255,255,0.9)";
            ctx.font = "bold 10px sans-serif";
            ctx.textBaseline = "bottom";
            ctx.fillText(totalVal.toFixed(1), x, yBase - actualBarH - ptoBarH - 4);
          }
          if (item.marks && spacing >= 14) {
            ctx.font = "10px sans-serif";
            ctx.textBaseline = "bottom";
            ctx.fillText(item.marks, x, yBase - actualBarH - ptoBarH - (totalVal > 0 ? 18 : 4));
          }

          if (i % labelEvery === 0) {
            ctx.fillStyle = "#94A3B8";
            ctx.font = "11px sans-serif";
            ctx.textBaseline = "middle";
            ctx.textAlign = "right";
            ctx.save();
            ctx.translate(x, padTop + chartH + 16);
            ctx.rotate(-Math.PI / 4);
            ctx.fillText(labels[i], 0, 0);
            ctx.restore();
          }
          ctx.textAlign = "center";
        });

        let tooltip = document.getElementById("ikg-chart-tooltip");
        if (!tooltip) {
          tooltip = document.createElement("div");
          tooltip.id = "ikg-chart-tooltip";
          tooltip.style.cssText =
            "position:absolute; background:var(--bg-elevated); color:var(--text-main); padding:10px 14px; border-radius:8px; font-size:12px; font-weight:500; border:1px solid var(--border); box-shadow:0 12px 28px rgba(0,0,0,0.6); pointer-events:none; opacity:0; transition:opacity 0.1s; z-index:100; white-space:nowrap; line-height:1.5; font-family:var(--font-family);";
          parent.appendChild(tooltip);
        }

        if (chartHoverHandler)
          canvas.removeEventListener("mousemove", chartHoverHandler);
        if (window.chartLeaveHandler)
          canvas.removeEventListener("mouseleave", window.chartLeaveHandler);

        chartHoverHandler = (e) => {
          const r = canvas.getBoundingClientRect();
          const mouseX = e.clientX - r.left;
          const chartX = mouseX - padLeft;
          if (chartX < 0 || chartX > chartW) {
            tooltip.style.opacity = 0;
            return;
          }

          const index = Math.floor(chartX / spacing);
          if (index >= 0 && index < dataItems.length) {
            const item = dataItems[index];
            const cleanPtoLabel = item.ptoType ? item.ptoType.split(" - ")[0] : "PTO";

            let text = `<div style="color:var(--text-muted); font-size:11px; margin-bottom:8px; font-weight:700; letter-spacing:0.05em; text-transform:uppercase;">${labels[index]}</div>`;

            if (item.isIgnored) {
              text += `<div style="color:var(--warn); font-size:9px; font-weight:700; margin-bottom:8px; background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); padding:2px 6px; border-radius:4px; width:fit-content;">⚠️ IGNORED PUNCH</div>`;
            }

            const totalHrs = item.effectiveHrs;
            const totalColor = item.isIgnored ? "var(--text-muted)" : goalColor(item.isGoalMet);

            text += `<div style="display: grid; grid-template-columns: 20px 1fr; gap: 4px 8px; align-items: center; font-size: 13px;">`;

            if (item.val > 0) {
              text += `
                <div style="text-align:center; font-size:14px;" title="Worked">⏱️</div>
                <div style="color:${item.isIgnored ? 'var(--text-muted)' : 'var(--text-main)'};"><b>${item.val.toFixed(2)}h</b></div>
              `;
            }
            if (item.pto > 0 && !item.isFullPTO) {
              text += `
                <div style="text-align:center; font-size:14px;" title="PTO">🏝️</div>
                <div style="color:var(--pto);"><b>${item.pto.toFixed(2)}h</b> <span style="font-size:10px; opacity:0.75;">(${cleanPtoLabel})</span></div>
              `;
            }
            if (item.pto > 0) text += ptoDetailHtml(item);

            if (item.isWeek) {
              text += `
                <div style="text-align:center; font-size:14px;" title="Target">🎯</div>
                <div style="color:var(--text-muted);">target <b>${item.baselineHrs.toFixed(2)}h</b> · ${item.days} day(s)</div>
              `;
            }
            if (totalHrs > 0) {
              text += `<div style="grid-column: 1 / -1; margin: 4px 0; border-top: 1px dashed var(--border);"></div>`;
              text += `
                <div style="text-align:center; font-size:14px;" title="Total">📊</div>
                <div style="color:${totalColor}; font-weight:700;">${totalHrs.toFixed(2)}h</div>
              `;
            } else if (item.isFullPTO) {
              text += `<div style="grid-column: 1 / -1; color:var(--pto); font-weight:700; margin-top:4px;">🏝️ Full Day PTO</div>`;
            }

            // 🎯 Add WFH Flag to Chart Tooltip
            if (item.isWFH && !item.isIgnored) {
              text += `<div style="grid-column: 1 / -1; color:var(--primary); font-weight:700; margin-top:4px; font-size:11px;">🏠 Work From Home</div>`;
            }

            text += `</div>`;

            if (item.isSpoofed) {
              text += `<div style="color:var(--warn); font-size:10px; margin-top:8px; font-weight:600;">⚠️ Manual Override Active</div>`;
            }

            tooltip.innerHTML = text;
            tooltip.style.left = `${mouseX + 20}px`;
            tooltip.style.top = `${e.clientY - r.top - 40}px`;
            tooltip.style.opacity = 1;
          } else {
            tooltip.style.opacity = 0;
          }
        };

        window.chartLeaveHandler = () => {
          tooltip.style.opacity = 0;
        };
        canvas.addEventListener("mousemove", chartHoverHandler);
        canvas.addEventListener("mouseleave", window.chartLeaveHandler);
      };

      GM_addStyle(`
            :root {
                --bg-base: #0B0D12; --bg-surface: #14171F; --bg-elevated: #1F232E;
                --primary: #3B82F6; --primary-hover: #60A5FA; --primary-glow: rgba(59, 130, 246, 0.15);
                --text-main: #F8FAFC; --text-muted: #94A3B8; --border: #2A2E39;
                --success: #10B981; --success-bg: rgba(16, 185, 129, 0.1);
                --danger: #EF4444; --danger-bg: rgba(239, 68, 68, 0.1);
                --warn: #F59E0B; --warn-bg: rgba(245, 158, 11, 0.1);
                --pto: #8B5CF6; --pto-bg: rgba(139, 92, 246, 0.1);
                --ot: #fc8403; --ot-bg: rgba(252, 132, 3, 0.12); --ot-border: rgba(252, 132, 3, 0.35);
                --font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            }
            #ikg-fab { position: fixed; bottom: 32px; right: 32px; background: var(--primary); color: #fff; padding: 14px 28px; border-radius: 50px; font-family: var(--font-family); font-weight: 600; font-size: 15px; cursor: pointer; box-shadow: 0 8px 24px var(--primary-glow); z-index: 9998; transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1); user-select: none; border: none; }
            #ikg-fab:hover { background: var(--primary-hover); transform: translateY(-3px); box-shadow: 0 12px 28px rgba(59, 130, 246, 0.3); }
            #ikg-modal-backdrop { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.75); backdrop-filter: blur(8px); z-index: 9999; display: none; align-items: center; justify-content: center; opacity: 0; transition: opacity 0.3s ease; font-family: var(--font-family); }
            #ikg-modal-backdrop.open { display: flex; opacity: 1; }
            #ikg-modal { width: 1300px; max-width: 95vw; height: 850px; max-height: 90vh; background: var(--bg-base); border-radius: 20px; border: 1px solid var(--border); box-shadow: 0 32px 64px rgba(0,0,0,0.8); display: flex; flex-direction: column; overflow: hidden; color: var(--text-main); transform: scale(0.97); transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1); position: relative; }
            #ikg-modal-backdrop.open #ikg-modal { transform: scale(1); }
            #ikg-modal-header { padding: 0 24px; height: 72px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; background: var(--bg-surface); gap: 16px; }
            .ikg-title-area { flex-shrink: 0;
              display: flex;
              align-items: center;
              gap: 8px;
              font-size: 18px;
              font-weight: 700;
              letter-spacing: -0.02em;
              white-space: nowrap;
          }
            .ikg-tab-group { display: flex; gap: 3px; height: 100%; align-items: center; margin-left: 14px; flex: 1 1 auto; min-width: 0; overflow-x: auto; scrollbar-width: none; }
            .ikg-tab-group::-webkit-scrollbar { display: none; }
            .ikg-tab { height: 100%; display: flex; align-items: center; gap: 5px; padding: 0 10px; cursor: pointer; font-size: 13px; font-weight: 600; white-space: nowrap; flex-shrink: 0; box-sizing: border-box; color: var(--text-muted); border-bottom: 3px solid transparent; border-top: 3px solid transparent; transition: 0.2s; user-select: none; }
            .ikg-tab:hover { color: var(--text-main); }
            .ikg-tab.active { color: var(--primary); border-bottom-color: var(--primary); }
            .ikg-header-actions { flex: 0 0 auto; flex-shrink: 0; display: flex; align-items: center; justify-content: flex-end; gap: 12px; }
            .ikg-header-status { font-size: 11px; font-weight: 600; padding: 6px 12px; border-radius: 20px; background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-muted); transition: 0.3s; user-select: none; display: inline-flex; align-items: center; white-space: nowrap; flex-shrink: 0; max-width: none; overflow: visible; }
            #ikg-close { cursor: pointer; font-size: 28px; color: var(--text-muted); line-height: 1; transition: color 0.2s; flex-shrink: 0; }
            #ikg-close:hover { color: var(--text-main); }
            #ikg-modal-body { display: flex; flex: 1; overflow: hidden; position: relative; }

            .ikg-view { display: none; width: 100%; height: 100%; flex: 1; }
            .ikg-view.active { display: flex; }
            #view-settings.active { justify-content: center; }

            #ikg-calendar-pane { flex: 2.5; border-right: 1px solid var(--border); display: flex; flex-direction: column; background: var(--bg-base); height: 100%; position: relative;}
            .ikg-cal-header { display: flex; justify-content: space-between; align-items: center; padding: 20px 32px; font-size: 22px; font-weight: 600; letter-spacing: -0.02em;}
            .ikg-cal-nav { background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-main); width: 36px; height: 36px; border-radius: 8px; cursor: pointer; display: flex; align-items: center; justify-content: center; transition: 0.2s; }
            .ikg-cal-nav:hover { background: var(--border); }
            .ikg-cal-nav.hidden { visibility: hidden; pointer-events: none; }
            .ikg-grid-header { display: grid; grid-template-columns: repeat(7, 1fr); text-align: right; font-size: 12px; color: var(--text-muted); text-transform: uppercase; padding: 0 16px 12px 16px; font-weight: 600; letter-spacing: 0.05em;}
            .ikg-grid-header div { padding-right: 12px; }
            .ikg-grid { display: grid; grid-template-columns: repeat(7, 1fr); grid-auto-rows: 1fr; gap: 1px; background: var(--border); flex: 1; overflow: hidden; border-top: 1px solid var(--border); }
            .ikg-day { background: var(--bg-surface); padding: 8px 10px; display: flex; flex-direction: column; transition: all 0.2s ease; position: relative; cursor: pointer; }
            .ikg-day.empty { background: var(--bg-base); cursor: default; }
            .ikg-day:hover:not(.empty) { background: var(--bg-elevated); z-index: 2; box-shadow: 0 4px 12px rgba(0,0,0,0.3); }
            .ikg-day.today {
                background: linear-gradient(180deg, rgba(59, 130, 246, 0.08) 0%, rgba(59, 130, 246, 0.02) 100%) !important;
                box-shadow: inset 0 0 0 1.5px var(--primary), 0 0 16px rgba(59, 130, 246, 0.25);
                z-index: 3;
                border-radius: 6px;
            }
            .ikg-date-header { display: flex; justify-content: flex-end; align-items: flex-start; margin-bottom: auto; min-height: 20px; gap: 4px; }
            .ikg-date-num { font-size: 14px; font-weight: 600; color: var(--text-muted); flex-shrink: 0; margin-left: auto; }
            .ikg-today-badge { background: var(--primary); color: #fff; font-size: 9px; font-weight: 800; padding: 2px 6px; border-radius: 10px; letter-spacing: 0.5px; box-shadow: 0 2px 4px rgba(59, 130, 246, 0.4); text-transform: uppercase; line-height: 1.2; flex-shrink: 0; }
            .ikg-day.today .ikg-date-num { background: var(--primary); color: #fff; width: 22px; height: 22px; display: flex; align-items: center; justify-content: center; border-radius: 50%; font-size: 12px; font-weight: 700; flex-shrink: 0; }
            .skeleton { animation: pulse 1.5s infinite; background: linear-gradient(90deg, var(--bg-surface) 0%, var(--bg-elevated) 50%, var(--bg-surface) 100%); background-size: 200% 100%; border-radius: 6px; }
            @keyframes pulse { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }
            .skel-hrs { height: 22px; width: 60px; margin-bottom: 8px; }
            .skel-box { height: 40px; width: 100%; }
            .ikg-cell-data { display: flex; flex-direction: column; gap: 4px; margin-top: auto; }
            .ikg-total-hrs { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; min-height: 20px; display:flex; align-items:center; gap:5px; }
            .ikg-total-hrs.good { color: var(--success); }
            .ikg-total-hrs.bad { color: var(--danger); }
            .ikg-total-hrs.pending { color: var(--warn); }
            .ikg-times { display: flex; flex-direction: column; gap: 2px; font-size: 10px; color: var(--text-muted); font-weight: 500; background: rgba(0, 0, 0, 0.28); padding: 5px 7px; border-radius: 6px; min-width: 0; }
            .ikg-times.pending { border: 1px dashed var(--warn); background: var(--warn-bg); }
            .ikg-day.today .ikg-times { background: rgba(59, 130, 246, 0.12); border: 1px solid rgba(59, 130, 246, 0.3); }
            .ikg-times div { display: flex; justify-content: space-between; align-items: center; line-height: 1.25; }
            .ikg-times span { color: var(--text-main); font-family: monospace; font-size: 10.5px; font-variant-numeric: tabular-nums; letter-spacing: -0.3px;}
            .ikg-times .ikg-time-label { color: var(--text-muted); font-size: 9px; font-weight: 700; letter-spacing: 0.5px; }
            .ikg-times span.ikg-punch-fixed { color: #F9A8D4; border-bottom: 1px dotted rgba(249, 168, 212, 0.6); }
            .ikg-times span.ikg-punch-pending { color: var(--warn); border-bottom: 1px dotted rgba(245, 158, 11, 0.6); }
            .ikg-pill-row { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 3px; margin-right: auto; margin-left: 2px; min-width: 0; max-width: calc(100% - 24px); }
            .ikg-pill { font-size: 8.5px; line-height: 12px; color: #fff; padding: 1.5px 5px; border-radius: 4px; font-weight: 700; letter-spacing: 0.4px; white-space: nowrap; cursor: help; }
            .ikg-pill--wfh { background: var(--primary); box-shadow: 0 1px 3px rgba(0,0,0,0.3); }
            .ikg-pill--pto { background: var(--pto); box-shadow: 0 1px 3px rgba(0,0,0,0.3); }
            .ikg-pill--fixed { background: #DB2777; box-shadow: 0 1px 3px rgba(0,0,0,0.3); }
            .ikg-pill--ot { background: linear-gradient(135deg, #FC8403, #E06000); border: 1px solid rgba(252, 132, 3, 0.5); box-shadow: 0 1px 3px rgba(0,0,0,0.3); }
            .ikg-pill--ot-pending { background: transparent; color: var(--ot); border: 1px dashed var(--ot); }
            .pto-pill { background: var(--pto-bg); color: var(--pto); border: 1px solid var(--pto); padding: 3px 6px; border-radius: 6px; font-size: 11px; font-weight: 600; text-align: center; margin-top:auto;}

            .ikg-summary-pane { flex: 1; padding: 14px 16px; overflow-y: auto; scrollbar-width: thin; background: var(--bg-surface); display: flex; flex-direction: column; gap: 10px; justify-content: flex-start; }
            .ikg-card { background: var(--bg-base); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; flex-shrink: 0; }
            .ikg-card-title { font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 10px; font-weight: 700; }
            #ikg-modal .ikg-application-link { display: inline-flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--text-main); text-decoration: underline; text-underline-offset: 3px; font-size: 12px; font-weight: 600; line-height: 1.4; text-transform: none; letter-spacing: normal; overflow-wrap: anywhere; min-width: 0; box-sizing: border-box; }
            #ikg-modal .ikg-application-link > span:first-child { min-width: 0; }
            #ikg-modal .ikg-application-link:hover { color: var(--primary); }
            #ikg-modal .ikg-application-link:focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; border-radius: 4px; }
            #ikg-modal .ikg-application-card { display: flex; flex-direction: column; gap: 4px; }
            #ikg-modal .ikg-application-card .ikg-card-title { margin-bottom: 4px; }
            #ikg-modal .ikg-application-link--row { min-height: 44px; padding: 8px 10px; border: 1px solid var(--border); background: var(--bg-surface); border-radius: 8px; text-decoration: none; }
            #ikg-modal .ikg-application-link--row:hover { border-color: var(--primary); background: var(--bg-elevated); }
            #ikg-modal .ikg-application-link--row small { display: block; color: var(--text-muted); font-size: 11px; font-weight: 400; margin-top: 2px; }
            #ikg-modal .ikg-application-actions { display: flex; flex-wrap: wrap; gap: 6px 12px; flex-basis: 100%; margin-top: 4px; }
            #ikg-modal .ikg-pto-head .ikg-application-link { margin-left: auto; }
            @media (max-width: 700px) {
                #ikg-modal-header { height: auto; flex-shrink: 0; flex-wrap: wrap; gap: 6px; padding: 10px; }
                #ikg-modal-header .ikg-title-area { min-width: 0; flex: 1 1 100%; }
                #ikg-modal-header .ikg-header-actions { flex: 1 1 100%; min-width: 0; justify-content: space-between; }
                #ikg-modal-header .ikg-header-status { min-width: 0; flex-shrink: 1; white-space: normal; overflow-wrap: anywhere; }
                #ikg-modal-header .ikg-tab-group { order: 3; flex: 1 1 100%; height: 38px; margin: 0; }
                #view-cal.active { flex-direction: column; overflow-y: auto; overflow-x: hidden; }
                #view-cal > .ikg-summary-pane { order: -1; flex: 0 0 auto; min-width: 0; overflow: visible; padding: 10px; }
                #view-cal .ikg-application-card { order: -1; }
                #view-cal > #ikg-calendar-pane { flex: 0 0 auto; height: 630px; overflow-x: auto; }
                #ikg-calendar-pane > .ikg-grid, #ikg-calendar-pane > .ikg-grid-header { min-width: 620px; }
                #ikg-modal .ikg-pto-pane { display: flex; flex-direction: column; overflow-y: auto; }
                #ikg-modal .ikg-pto-col { flex: 0 0 auto; overflow: visible; padding: 16px; min-width: 0; }
                #ikg-modal .ikg-pto-onboard { padding: 16px; }
                #ikg-modal .ikg-pto-head { flex-wrap: wrap; }
            }
            .ikg-stat-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12.5px; font-weight: 500;}
            .ikg-stat-row:last-child { margin-bottom: 0; }
            .ikg-stat-val { font-weight: 600; color: var(--text-main); font-size: 13px;}
            .ikg-stat-val.good { color: var(--success); }
            .ikg-stat-val.bad { color: var(--danger); }
            #ikg-active-shift { background: var(--bg-base); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; transition: all 0.3s ease; flex-shrink: 0; box-shadow: 0 4px 16px rgba(0,0,0,0.12); }
            .ikg-active-header { color: var(--primary); font-weight: 600; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between; font-size: 13.5px;}
            .ikg-btn-outline { background: transparent; border: 1px solid var(--border); color: var(--text-muted); padding: 5px 8px; border-radius: 6px; cursor: pointer; font-size: 11px; font-weight: 600; text-decoration: none; text-align: center; display: inline-flex; align-items: center; justify-content: center; gap: 4px; transition: 0.15s; }
            .ikg-btn-outline:hover { background: var(--bg-elevated); color: var(--text-main); border-color: var(--primary); }
            .ikg-toolbar-btn { background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-main); padding: 5px 9px; border-radius: 6px; cursor: pointer; font-size: 11px; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 5px; transition: 0.15s; box-sizing: border-box; }
            .ikg-toolbar-btn:hover { border-color: var(--primary); color: #fff; background: var(--primary-glow); }

            .ikg-popup-modal { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) scale(0.95); background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 16px; padding: 24px; box-shadow: 0 24px 48px rgba(0,0,0,0.9); z-index: 100; display: none; opacity: 0; transition: all 0.2s ease; }
            .ikg-popup-modal.open { display: block; opacity: 1; transform: translate(-50%, -50%) scale(1); }
            #ikg-day-modal { width: 330px; max-width: 92vw; border-radius: 16px; padding: 16px 18px; background: var(--bg-surface); border: 1px solid var(--border); box-shadow: 0 20px 48px rgba(0, 0, 0, 0.6); display: none; flex-direction: column; gap: 10px; }
            #ikg-day-modal.open { display: flex; max-height: 90vh; overflow-y: auto; box-sizing: border-box; }
            #ikg-day-modal > * { flex-shrink: 0; }
            @media (max-width: 760px) {
              #ikg-day-modal.open { position: fixed; max-height: 82vh; max-width: 90vw; padding: 14px; }
              #ikg-day-modal .dm-override-grid { grid-template-columns: minmax(0, 1fr); }
              #ikg-day-modal .dm-date-row { flex-wrap: wrap; }
            }
            .dm-office { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
            #dm-office-status { flex:1 1 100px; font-size:12px; line-height:1.45; }
            #dm-refresh { min-height:44px; border:1px solid var(--border); background:var(--bg-elevated); color:var(--text-main); border-radius:9px; padding:8px 12px; font:inherit; font-size:13px; font-weight:600; cursor:pointer; }
            #dm-refresh:hover:not(:disabled) { border-color:var(--primary); }
            #dm-refresh:focus-visible { outline:2px solid var(--primary); outline-offset:2px; }
            #dm-refresh:disabled { opacity:.65; cursor:default; }
            #ikg-net-modal { width: min(820px, 92%); max-height: 86%; overflow: hidden; flex-direction: column; box-sizing: border-box; }
            #ikg-net-modal.open { display: flex; }
            #nl-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
            #nl-body > * { flex-shrink: 0; }
            #nl-body > .nl-tape { flex: 0 1 auto; min-height: 140px; }
            .snd-toast { position: absolute; right: 20px; bottom: 20px; z-index: 90; width: min(320px, calc(100% - 40px)); box-sizing: border-box; padding: 14px 14px 10px; border-radius: 16px; background: linear-gradient(160deg, var(--bg-elevated), var(--bg-base)); border: 1px solid var(--border); box-shadow: 0 18px 40px rgba(0,0,0,0.45), 0 0 0 1px var(--primary-glow); opacity: 0; transform: translateY(16px) scale(0.98); transition: opacity 0.2s ease, transform 0.25s cubic-bezier(0.16, 1, 0.3, 1); pointer-events: none; }
            .snd-toast.open { opacity: 1; transform: none; pointer-events: auto; }
            .snd-head { display: flex; align-items: center; gap: 12px; }
            .snd-disc { flex: 0 0 44px; height: 44px; border-radius: 50%; background: radial-gradient(circle, var(--bg-base) 0 5px, transparent 6px), conic-gradient(#3B82F6, #8B5CF6, #EC4899, #F59E0B, #3B82F6); box-shadow: inset 0 0 0 3px rgba(255,255,255,0.08); }
            .snd-meta { flex: 1; min-width: 0; line-height: 1.25; }
            .snd-kicker { font-size: 10px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--primary); }
            .snd-name { font-size: 15px; font-weight: 700; color: var(--text-main); }
            .snd-sub { font-size: 12px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .snd-eq { display: flex; align-items: flex-end; gap: 2px; height: 16px; opacity: 0.35; }
            .snd-eq i { width: 3px; height: 4px; border-radius: 2px; background: var(--primary); transform-origin: bottom; }
            .snd-x { all: unset; align-self: flex-start; width: 22px; height: 22px; line-height: 22px; text-align: center; border-radius: 6px; font-size: 16px; color: var(--text-muted); cursor: pointer; }
            .snd-x:hover, .snd-x:focus-visible { color: var(--text-main); background: var(--border); }
            .snd-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 12px; }
            .snd-btn { all: unset; box-sizing: border-box; text-align: center; padding: 8px 10px; border-radius: 10px; font-size: 13px; font-weight: 700; color: var(--text-main); border: 1px solid var(--border); cursor: pointer; transition: background 0.15s, border-color 0.15s; }
            .snd-btn:hover { border-color: var(--primary); background: var(--primary-glow); }
            .snd-btn:focus-visible, .snd-keep:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
            .snd-btn--primary { background: var(--primary); border-color: var(--primary); color: #fff; }
            .snd-btn--primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
            .snd-keep { all: unset; display: block; margin: 8px auto 0; font-size: 11px; color: var(--text-muted); cursor: pointer; }
            .snd-keep:hover { color: var(--text-main); text-decoration: underline; }
            .snd-keep[hidden] { display: none; }
            .snd-toast.is-playing .snd-disc { animation: sndSpin 3s linear infinite; }
            .snd-toast.is-playing .snd-eq { opacity: 1; }
            .snd-toast.is-playing .snd-eq i { animation: sndEq 0.9s ease-in-out infinite; }
            .snd-toast.is-playing .snd-eq i:nth-child(2) { animation-delay: -0.3s; }
            .snd-toast.is-playing .snd-eq i:nth-child(3) { animation-delay: -0.6s; }
            .snd-toast.is-playing .snd-eq i:nth-child(4) { animation-delay: -0.15s; }
            @keyframes sndSpin { to { transform: rotate(360deg); } }
            @keyframes sndEq { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(4); } }
            @media (prefers-reduced-motion: reduce) { .snd-toast, .snd-toast.is-playing .snd-disc, .snd-toast.is-playing .snd-eq i { animation: none !important; transition: none !important; } }
            .ikg-net-row { margin: 12px -8px 0 !important; padding: 12px 8px 8px; border-top: 1px solid var(--border); border-radius: 0 0 8px 8px; cursor: pointer; transition: background 0.15s; outline: none; }
            .ikg-net-row:hover, .ikg-net-row:focus-visible { background: var(--primary-glow); }
            .ikg-net-row:focus-visible { box-shadow: inset 0 0 0 2px var(--primary); }
            .ikg-net-label { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
            .ikg-net-explain { font-size: 11px; font-weight: 700; line-height: 1; padding: 4px 8px; border-radius: 999px; color: var(--primary); background: var(--primary-glow); border: 1px solid var(--primary); white-space: nowrap; transition: background 0.15s, color 0.15s; }
            .ikg-net-row:hover .ikg-net-explain, .ikg-net-row:focus-visible .ikg-net-explain { background: var(--primary); color: #fff; }
            .nl-formula { font-size: 14px; font-weight: 600; color: var(--text-main); margin-bottom: 4px; }
            .nl-split { font-size: 12px; color: var(--text-muted); margin-bottom: 12px; }
            .pos { color: var(--success); } .neg { color: var(--danger); }
            .nl-chart { width: 100%; height: auto; display: block; margin-bottom: 12px; }
            .nl-legend { margin: -4px 0 12px; }
            .nl-empty { color: var(--text-muted); font-size: 13px; padding: 16px 0; }
            .nl-tape { position: relative; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; border-top: 1px solid var(--border); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
            .nl-tape > .nl-row.nl-head { position: sticky; top: 0; z-index: 1; background: var(--bg-elevated); }
            .nl-tape > .nl-row.nl-total { position: sticky; bottom: 0; z-index: 1; background: var(--bg-elevated); }
            .nl-row { display: grid; grid-template-columns: 11ch minmax(0, 1fr) 15ch 13ch; gap: 8px; padding: 5px 6px; border-bottom: 1px dashed var(--border); align-items: baseline; cursor: pointer; color: var(--text-main); }
            .nl-row:hover, .nl-row.is-flash { background: var(--primary-glow); }
            .nl-head, .nl-total { cursor: default; color: var(--text-muted); font-weight: 700; }
            .nl-head:hover, .nl-total:hover { background: transparent; }
            .nl-total { color: var(--text-main); border-bottom: none; border-top: 1px solid var(--border); }
            .nl-row > span { white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
            .nl-run { text-align: right; border-left: 1px solid var(--border); padding-left: 8px; }
            .nl-steps { grid-column: 2 / -1; color: var(--text-muted); font-size: 11px; white-space: pre-wrap; padding: 2px 0 2px 8px; border-left: 2px solid var(--pto); }
            .nl-excluded { margin-top: 12px; font-size: 12px; color: var(--text-muted); display: flex; flex-direction: column; gap: 4px; }
            .nl-excluded summary { cursor: pointer; color: var(--text-main); font-weight: 600; }
            .nl-actions { display: flex; justify-content: flex-end; margin-top: 12px; }
            .modal-overlay { position: absolute; top:0; left:0; right:0; bottom:0; background: rgba(0,0,0,0.5); backdrop-filter: blur(2px); z-index: 99; display: none; }
            .modal-overlay.open { display: block; }
            .dm-title { font-size: 18px; font-weight: 600; margin-bottom: 16px; color: var(--text-main); display:flex; justify-content:space-between; align-items:center;}
            .dm-toggle { display: flex; align-items: center; justify-content: space-between; background: var(--bg-base); padding: 12px 16px; border-radius: 8px; border: 1px solid var(--border); cursor: pointer; user-select: none; }
            .dm-toggle.active { border-color: var(--pto); background: var(--pto-bg); }
            .dm-btn { width: 100%; background: var(--primary); color: #fff; border: none; padding: 12px; border-radius: 8px; font-weight: 600; margin-top: 16px; cursor: pointer; transition: 0.2s;}
            .dm-btn:hover { background: var(--primary-hover); }

            .shift-actions-grid { display: grid; grid-template-columns: 1fr auto; gap: 8px; margin-top: 12px; }
            .shift-export-row { display: flex; gap: 12px; margin-top: 12px; justify-content: space-between; border-top: 1px dashed var(--border); padding-top: 10px; }
            .export-link { font-size: 11px; color: var(--text-muted); text-decoration: none; display: flex; align-items: center; gap: 4px; transition: 0.2s; font-weight: 600; }
            .export-link:hover { color: var(--text-main); }
            .btn-cancel { background: transparent; color: var(--danger); border: 1px solid var(--danger); padding: 8px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 600; transition: 0.2s; margin-top: 0; }
            .btn-cancel:hover { background: var(--danger-bg); }

            .ikg-bucket-select { border: 1px solid var(--border) !important; border-radius: 8px; background-color: var(--bg-elevated) !important; white-space: nowrap; width: 9.5em; box-sizing: border-box; }
            select.ikg-filter-btn {
                appearance: none; -webkit-appearance: none; -moz-appearance: none;
                padding-right: 20px !important;
                background-image: url("data:image/svg+xml;utf8,<svg fill='%2394A3B8' height='18' viewBox='0 0 24 24' width='18' xmlns='http://www.w3.org/2000/svg'><path d='M7 10l5 5 5-5z'/></svg>") !important;
                background-repeat: no-repeat !important;
                background-position: right 2px center !important;
                background-color: transparent;
                outline: none; cursor: pointer; text-align: center;
                font-family: inherit;
            }
            select.ikg-filter-btn.active {
                background-image: url("data:image/svg+xml;utf8,<svg fill='%233B82F6' height='18' viewBox='0 0 24 24' width='18' xmlns='http://www.w3.org/2000/svg'><path d='M7 10l5 5 5-5z'/></svg>") !important;
                background-color: var(--bg-surface);
            }
            select.ikg-filter-btn option { background: var(--bg-elevated); color: var(--text-main); }

            .ikg-cal-group { display: flex; gap: 8px; align-items: center; background: var(--bg-surface); padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); position: absolute; top: 100%; right: 0; margin-top: 6px; z-index: 50; box-shadow: 0 6px 16px rgba(0,0,0,0.4); justify-content: flex-end; }
            .ikg-cal-input-wrapper { position: relative; display: flex; align-items: center; }
            .ikg-ov-dateinput { padding: 6px 26px 6px 10px; border: 1px solid var(--border); background: var(--bg-base); color: var(--text-main); font-size: 12px; outline: none; width: 110px; cursor: pointer; text-align: center; border-radius: 4px; transition: 0.2s; font-family: var(--font-family); }
            .ikg-ov-dateinput:hover, .ikg-ov-dateinput.active { border-color: var(--primary); }
            .ikg-cal-clear-btn { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); background: none; border: none; font-size: 14px; color: var(--text-muted); cursor: pointer; padding: 2px; border-radius: 50%; display: none; line-height: 1;}
            .ikg-cal-clear-btn:hover { color: var(--danger); }
            .ikg-cal-popup { display: none; position: absolute; top: 115%; right: 0; background: var(--bg-elevated); color: var(--text-main); border-radius: 8px; padding: 20px; border: 1px solid var(--border); box-shadow: 0 10px 30px rgba(0,0,0,0.8); z-index: 1000000; flex-direction: row; gap: 30px; user-select: none;}
            .ikg-cal-popup.active { display: flex; }
            .ikg-cal-month { width: 230px; }
            .ikg-cal-header-popup { display: flex; justify-content: space-between; align-items: center; font-size: 14px; font-weight: bold; margin-bottom: 16px; padding: 0 4px; }
            .ikg-cal-month-title { flex-grow: 1; text-align: center; letter-spacing: 0.5px; color: var(--text-main); }
            .ikg-cal-btn { background: var(--bg-surface); border: 1px solid var(--border); color: var(--text-muted); font-size: 12px; cursor: pointer; width: 24px; height: 24px; border-radius: 6px; transition: 0.2s; display: flex; align-items: center; justify-content: center; padding: 0; }
            .ikg-cal-btn:hover { color: #fff; background: var(--primary); border-color: var(--primary); }
            .ikg-cal-btn-placeholder { width: 24px; }
            .ikg-cal-weekdays { display: grid; grid-template-columns: repeat(7, 1fr); text-align: center; color: var(--primary); font-size: 11px; margin-bottom: 8px; font-weight: 600; }
            .ikg-cal-days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px 0; }
            .ikg-cal-day-cell { padding: 8px 0; text-align: center; cursor: pointer; font-size: 12px; color: var(--text-main); font-weight: 500; border-radius: 4px; }
            .ikg-cal-day-cell.disabled { opacity: 0.2; cursor: not-allowed; }
            .ikg-cal-day-cell:not(.empty):not(.disabled):hover { background: var(--border); }
            .ikg-cal-day-cell.in-range { background: var(--primary-glow); }
            .ikg-cal-day-cell.start-date, .ikg-cal-day-cell.end-date { background: var(--primary); color: #fff; }

            #view-settings { padding: 32px 48px; overflow-y: auto; background: var(--bg-surface); }
            .set-container { width: 100%; max-width: 900px; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; align-items: start; }
            .set-header-wrap { grid-column: 1 / -1; margin-bottom: 0; }
            .set-header { font-size: 24px; font-weight: 700; color: var(--text-main); margin-bottom: 8px; letter-spacing: -0.02em; }
            .set-group { display: flex; flex-direction: column; gap: 12px; margin-bottom: 20px; }
            .set-group:last-child { margin-bottom: 0; }
            .set-label { font-size: 12px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; }
            .set-row { display: flex; gap: 12px; align-items: center; }
            .set-input { width: 100%; background: var(--bg-base); color: var(--text-main); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: var(--font-family); font-size: 14px; outline: none; }
            .set-input:focus { border-color: var(--primary); }
            .set-select { flex: 1; background: var(--bg-base); color: var(--text-main); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: var(--font-family); font-size: 14px; outline: none; cursor:pointer; }
            .set-select:focus { border-color: var(--primary); }
            .file-upload-wrapper { display: none; margin-top: 8px; border: 1px dashed var(--border); border-radius: 8px; padding: 16px; text-align: center; background: var(--bg-base); transition: 0.2s; }
            .file-upload-wrapper.visible { display: block; }
            .file-upload-label { cursor: pointer; color: var(--primary); font-weight: 600; font-size: 13px; display: inline-block; padding: 6px 16px; background: var(--primary-glow); border-radius: 6px; transition: 0.2s;}
            .file-upload-label:hover { background: rgba(59, 130, 246, 0.25); }
            .file-name { font-size: 11px; color: var(--text-muted); margin-top: 10px; word-break: break-all; }
            .checkbox-label { display: flex; align-items: center; gap: 8px; font-size: 14px; color: var(--text-main); cursor: pointer; }
            .ikg-sync-btn { width: 100%; background: var(--primary); color: #fff; border: none; padding: 12px; border-radius: 10px; font-weight: 600; font-size: 14px; cursor: pointer; text-align: center; transition: 0.2s; box-shadow: 0 4px 12px var(--primary-glow); }
            .ikg-sync-btn:hover:not(:disabled) { background: var(--primary-hover); transform: translateY(-1px); }
            .ikg-sync-btn:disabled { background: var(--bg-elevated); color: var(--text-muted); cursor: not-allowed; box-shadow: none; border: 1px solid var(--border); }

            #ikg-ringing-overlay { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.85); backdrop-filter: blur(10px); z-index: 99999; display: none; align-items: center; justify-content: center; opacity: 0; transition: opacity 0.3s; font-family: var(--font-family); }
            #ikg-ringing-overlay.active { display: flex; opacity: 1; }
            .ringing-box { background: var(--bg-surface); border: 1px solid var(--border); border-radius: 24px; padding: 40px; width: 400px; max-width: 90vw; text-align: center; box-shadow: 0 0 100px rgba(59, 130, 246, 0.2); animation: ringPulse 2s infinite; }
            @keyframes ringPulse { 0% { box-shadow: 0 0 40px rgba(59, 130, 246, 0.2); transform: scale(1); } 50% { box-shadow: 0 0 80px rgba(59, 130, 246, 0.5); transform: scale(1.02); } 100% { box-shadow: 0 0 40px rgba(59, 130, 246, 0.2); transform: scale(1); } }
            .ringing-icon { font-size: 64px; margin-bottom: 16px; animation: shake 0.5s infinite; display: inline-block; }
            @keyframes shake { 0% { transform: rotate(0deg); } 25% { transform: rotate(15deg); } 50% { transform: rotate(0deg); } 75% { transform: rotate(-15deg); } 100% { transform: rotate(0deg); } }
            .ringing-title { font-size: 28px; font-weight: 700; color: var(--text-main); margin-bottom: 8px; }
            .ringing-subtitle { font-size: 15px; color: var(--text-muted); margin-bottom: 32px; }
            .ringing-actions { display: flex; flex-direction: column; gap: 12px; }
            .ring-btn { width: 100%; padding: 16px; border-radius: 12px; font-size: 16px; font-weight: 700; cursor: pointer; border: none; transition: 0.2s; }
            .ring-btn.stop { background: var(--danger); color: #fff; box-shadow: 0 8px 24px rgba(239, 68, 68, 0.3); }
            .ring-btn.stop:hover { background: #DC2626; transform: translateY(-2px); box-shadow: 0 12px 28px rgba(239, 68, 68, 0.4); }
            .ring-btn.snooze { background: var(--bg-elevated); color: var(--text-main); border: 1px solid var(--border); }
            .ring-btn.snooze:hover { background: var(--border); }

            #ikg-chart-pane { flex: 2.5; border-right: 1px solid var(--border); background: var(--bg-base); padding: 32px; display: flex; flex-direction: column; overflow: hidden; position: relative; container-type: inline-size; container-name: chartpane; min-width: 0; }
            @container chartpane (max-width: 860px) {
                .ikg-chart-title { font-size: 16px; }
                .ikg-chart-header-row, .ikg-chart-controls { gap: 6px; }
                .ikg-chart-header-row .ikg-filter-btn { padding: 6px 8px; font-size: 11px; }
                .ikg-chart-header-row select.ikg-filter-btn { padding-right: 18px !important; }
            }
            @container chartpane (max-width: 720px) {
                .ikg-chart-title { display: none; }
            }
            .ikg-chart-header-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: nowrap; margin-bottom: 24px; }
            .ikg-chart-header-row > * { flex-shrink: 0; }
            .ikg-chart-header-row > :last-child { flex-shrink: 1; min-width: 0; }
            .ikg-chart-title { font-size: 20px; font-weight: 600; letter-spacing: -0.02em; color: var(--text-main); white-space: nowrap; }
            .ikg-chart-controls { display: flex; gap: 10px; align-items: center; flex-wrap: nowrap; min-width: 0; }
            .ikg-chart-controls > * { flex-shrink: 0; }
            .ikg-range-wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; flex-shrink: 1 !important; min-width: 0; }
            .ikg-range-group { max-width: 100%; overflow-x: auto; scrollbar-width: none; }
            .ikg-range-group::-webkit-scrollbar { display: none; }
            .ikg-filter-group { display: flex; background: var(--bg-elevated); border-radius: 8px; padding: 4px; border: 1px solid var(--border); }
            .ikg-filter-btn { white-space: nowrap; background: transparent; color: var(--text-muted); border: none; padding: 6px 12px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; transition: 0.2s; }
            .ikg-filter-btn:hover:not(.active) { color: var(--text-main); }
            .ikg-filter-btn.active { background: var(--bg-surface); color: var(--primary); box-shadow: 0 2px 8px rgba(0,0,0,0.2); }
            .ikg-canvas-container { flex: 1; position: relative; width: 100%; height: 100%; min-height: 0; }
            .ikg-canvas-container canvas { width: 100% !important; height: 100% !important; display: block; }

            #ikg-heatmap-wrapper { display: none; height: 100%; width: 100%; flex-direction: column; gap: 8px; min-height: 0; --hm-cell-w: 24px; --hm-cell-h: 34px; }
            .hm-scroller { flex: 1; min-height: 0; overflow-x: auto; overflow-y: auto; padding-bottom: 6px; scrollbar-width: thin; }
            .hm-scroller::-webkit-scrollbar { height: 6px; width: 6px; }
            .hm-scroller::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
            .hm-inner { display: flex; gap: 6px; width: max-content; min-width: 100%; }
            .hm-y-axis { position: sticky; left: 0; z-index: 2; background: var(--bg-surface); display: grid; grid-template-rows: 16px repeat(7, var(--hm-cell-h)); gap: 4px; font-size: 10px; color: var(--text-muted); width: 30px; padding-right: 4px; text-align: right; align-items: center; }
            .hm-body { display: flex; flex-direction: column; gap: 4px; }
            #ikg-heatmap-months { display: grid; grid-auto-flow: column; grid-auto-columns: var(--hm-cell-w); gap: 4px; height: 16px; font-size: 11px; color: var(--text-muted); font-weight: 500; white-space: nowrap; }
            #ikg-heatmap-months .hm-year { color: var(--text-main); font-weight: 700; border-left: 2px solid var(--text-muted); padding-left: 3px; }
            #ikg-heatmap-grid { display: grid; grid-template-rows: repeat(7, var(--hm-cell-h)); grid-auto-flow: column; grid-auto-columns: var(--hm-cell-w); gap: 4px; }
            .ikg-heat-sq {
                position: relative; box-sizing: border-box;
                --hm-mark: clamp(11px, calc(min(var(--hm-cell-w), var(--hm-cell-h)) * 0.36), 18px);
                border-radius: 4px; width: var(--hm-cell-w); height: var(--hm-cell-h);
                cursor: pointer; transition: transform 0.1s; display: flex; align-items: center; justify-content: center;
                font-size: clamp(9px, calc(var(--hm-cell-w) * 0.36), 14px); font-weight: 700; color: rgba(255,255,255,0.95); user-select: none; overflow: hidden;
            }
            .ikg-heat-sq:hover { transform: scale(1.08); z-index: 1; }
            .ikg-heat-sq.is-rest { opacity: 0.35; }
            .ikg-heat-sq.is-norecord { background: repeating-linear-gradient(45deg, var(--bg-elevated) 0 4px, transparent 4px 8px) !important; color: var(--text-muted); }
            .ikg-heat-sq.is-hidden { visibility: hidden; pointer-events: none; }
            .ikg-heat-sq.is-pending { outline: 1px dashed var(--pto); outline-offset: -1px; }
            .ikg-heat-sq.is-muted { color: var(--text-muted); }
            .heat-marks { position: absolute; top: 3px; right: 3px; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 1px; font-size: var(--hm-mark); line-height: 1; pointer-events: none; filter: drop-shadow(0 1px 1px rgba(0,0,0,0.6)); }
            .ikg-heat-sq.has-marks { padding-top: calc(var(--hm-mark) * 0.8); }
            #ikg-heatmap-wrapper.is-narrow .heat-date { display: none; }
            #ikg-heatmap-wrapper.is-narrow .heat-marks { left: 0; right: 0; justify-content: center; }
            .heat-date { position: absolute; top: 3px; left: 4px; font-size: 8px; color: rgba(255,255,255,0.6); font-weight: 600; pointer-events: none; transition: opacity 0.2s;}
            .hm-footer { display: flex; align-items: center; gap: 12px 20px; flex-wrap: wrap; justify-content: space-between; }
            .hm-width { display: inline-flex; align-items: center; gap: 8px; font-size: 11px; color: var(--text-muted); white-space: nowrap; cursor: pointer; }
            .hm-width input { width: 120px; accent-color: var(--primary); cursor: pointer; }
            .hm-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 11px; color: var(--text-muted); align-items: center; }
            .hm-legend > span { display: inline-flex; align-items: center; gap: 5px; }
            .hm-legend .ikg-heat-sq { --hm-cell-w: 14px; --hm-cell-h: 14px; font-size: 7px; cursor: default; }
            .hm-legend .ikg-heat-sq:hover { transform: none; }
            .hm-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: var(--text-muted); font-size: 13px; text-align: center; }
            .hm-empty button { font: inherit; font-weight: 600; color: var(--primary); background: transparent; border: 1px solid var(--primary); border-radius: 8px; padding: 6px 14px; cursor: pointer; }
            .hm-empty[hidden], .hm-scroller[hidden] { display: none; }
            .hm-empty.is-syncing { animation: ikgHmPulse 1.4s ease-in-out infinite; }
            @keyframes ikgHmPulse { 50% { opacity: 0.5; } }
            #view-audit { padding: 32px 48px; overflow-y: auto; background: var(--bg-surface); flex-direction: column;}
            .audit-table { width: 100%; border-collapse: collapse; margin-bottom: 32px; font-size: 13px; }
            .audit-table th { text-align: left; padding: 12px; border-bottom: 1px solid var(--border); color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; font-size: 11px;}
            .audit-table td { padding: 12px; border-bottom: 1px solid var(--border); color: var(--text-main); font-family: monospace; font-size: 12px; }
            .audit-table tr:hover { background: var(--bg-elevated); }

            /* 🎯 TOOLTIP BASE & BOUNDARY BREAKOUT FIX */
          .ikg-day { overflow: visible !important; }
          .ikg-grid > .ikg-day:hover { z-index: 1000 !important; }

          .ikg-fast-tt { position: relative; cursor: help; border-bottom: 1px dotted rgba(148, 163, 184, 0.5); display: inline-block; }
          .ikg-fast-tt.no-dot { border-bottom: none; }
          .ikg-fast-tt:not([data-title])::after,
          .ikg-fast-tt[data-title=""]::after {
              display: none !important;
          }
          .ikg-fast-tt::after {
              content: attr(data-title);
              position: absolute;
              bottom: 125%;
              left: 50%;
              transform: translateX(-50%) translateY(4px);
              width: max-content;
              max-width: 260px;
              background: var(--bg-elevated);
              color: var(--text-main);
              font-family: var(--font-family);
              font-size: 11px;
              font-weight: 500;
              padding: 6px 10px;
              border-radius: 6px;
              border: 1px solid var(--border);
              box-shadow: 0 12px 28px rgba(0,0,0,0.95);
              opacity: 0;
              visibility: hidden;
              transition: opacity 0.05s linear 0s, transform 0.05s linear 0s;
              will-change: opacity, transform;
              z-index: 100001;
              pointer-events: none;
              white-space: pre-line;
              line-height: 1.4;
              text-align: center;
              margin-bottom: 6px;
              overflow: hidden;
              box-sizing: border-box;
              word-break: break-word;
          }
          .ikg-fast-tt:hover::after {
              opacity: 1;
              visibility: visible;
              transform: translateX(-50%) translateY(0);
          }

          /* 🎯 CALENDAR GRID PILL TOOLTIPS: Downward by default, topmost stacking */
          .ikg-grid .ikg-pill.ikg-fast-tt::after {
              bottom: auto !important;
              top: 100% !important;
              margin-top: 4px !important;
              margin-bottom: 0 !important;
              left: 0 !important;
              right: auto !important;
              transform: translateY(-4px) !important;
              text-align: left !important;
              max-width: 320px !important;
              min-width: 220px !important;
              width: max-content !important;
              z-index: 999999 !important;
              overflow: hidden !important;
              box-sizing: border-box !important;
              box-shadow: 0 16px 36px rgba(0, 0, 0, 0.95), 0 0 0 1px rgba(255, 255, 255, 0.08) !important;
          }
          .ikg-grid .ikg-pill.ikg-fast-tt:hover::after {
              transform: translateY(0) !important;
              opacity: 1 !important;
              visibility: visible !important;
          }

          /* Bottom rows: open upward so they don't clip the bottom of the grid */
          .ikg-grid > .ikg-day:nth-last-child(-n+14) .ikg-pill.ikg-fast-tt::after {
              bottom: 100% !important;
              top: auto !important;
              margin-top: 0 !important;
              margin-bottom: 4px !important;
              transform: translateY(4px) !important;
          }
          .ikg-grid > .ikg-day:nth-last-child(-n+14) .ikg-pill.ikg-fast-tt:hover::after {
              transform: translateY(0) !important;
          }

          /* Rightmost columns (Fri / Sat): align to the right edge to prevent horizontal clipping */
          .ikg-grid > .ikg-day:nth-child(7n+6) .ikg-pill.ikg-fast-tt::after,
          .ikg-grid > .ikg-day:nth-child(7n) .ikg-pill.ikg-fast-tt::after {
              left: auto !important;
              right: 0 !important;
          }

          /* Left & Right Edge Alignments */
          .ikg-fast-tt.tt-right::after { left: auto; right: 0; transform: translateX(0) translateY(4px); }
          .ikg-fast-tt.tt-right:hover::after { transform: translateX(0) translateY(0); }

            span[title] { border-bottom: 1px dotted rgba(148, 163, 184, 0.5); cursor: help; }

            /* 🎯 NEW DATA GLOW ANIMATIONS */
        @keyframes ikgGlowPulse {
            0% { box-shadow: inset 0 0 0px var(--primary), 0 0 0px var(--primary); border-color: var(--primary); }
            50% { box-shadow: inset 0 0 15px var(--primary), 0 0 20px var(--primary); border-color: var(--primary-hover); }
            100% { box-shadow: inset 0 0 0px var(--primary), 0 0 0px var(--primary); border-color: var(--border); }
        }
        .ikg-day.wfh-updated {
            animation: ikgGlowPulse 2.5s ease-in-out infinite;
            border: 1px solid var(--primary) !important;
            z-index: 5;
        }
        .ikg-day.wfh-updated::before {
            content: '✨ UPDATED';
            position: absolute;
            top: 4px;
            left: 6px;
            font-size: 8px;
            font-weight: 800;
            color: var(--primary);
            letter-spacing: 0.5px;
            pointer-events: none;
        }

        @keyframes ikgPtoFocusPulse {
            0%, 100% { box-shadow: inset 0 0 0 var(--pto), 0 0 0 var(--pto); }
            50% { box-shadow: inset 0 0 16px rgba(139, 92, 246, 0.55), 0 0 22px rgba(139, 92, 246, 0.8); }
        }
        .ikg-day.ikg-day--focus { animation: ikgPtoFocusPulse 1.2s ease-in-out 3; border: 1px solid var(--pto) !important; background: var(--pto-bg); z-index: 6; }

        .ikg-pill-text { display: inline-block; max-width: 65px; overflow: hidden; text-overflow: ellipsis; vertical-align: bottom; }
        .ikg-pill--pending { background: transparent; color: var(--pto); border: 1px dashed var(--pto); padding: 1px 4px; }
        .ikg-pill--event { background: rgba(59, 130, 246, 0.1); color: var(--primary-hover); border: 1px solid var(--primary); padding: 1px 4px; }
        .ikg-pill--wfh-off { background: transparent; color: var(--text-muted); border: 1px solid var(--border); padding: 1px 4px; }
        .ikg-event-cell { background: rgba(59, 130, 246, 0.1) !important; color: var(--primary-hover) !important; border-color: var(--primary) !important; display: block; }
        .ikg-attn-badge { display: inline-block; font-size: 9px; line-height: 12px; font-weight: 800; color: var(--warn); background: var(--warn-bg); border: 1px solid var(--warn); padding: 1px 4px; border-radius: 4px; white-space: nowrap; flex-shrink: 0; cursor: help; }
        .ikg-reason-badge { display: inline-block; font-size: 9px; line-height: 12px; font-weight: 800; letter-spacing: 0.4px; color: var(--danger); background: var(--danger-bg); border: 1px solid rgba(239, 68, 68, 0.55); padding: 1px 4px; border-radius: 4px; white-space: nowrap; flex-shrink: 0; cursor: help; }
        .ikg-reason-cell { margin-top: auto; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; font-size: 10.5px; color: var(--text-muted); line-height: 1.3; }
        .ikg-wfh-off-line { font-size: 10px; color: var(--text-muted); font-weight: 500; text-align: right; margin-top: 2px; }
        .ikg-miss-group { display: flex; flex-direction: column; gap: 6px; padding-bottom: 8px; border-bottom: 1px dashed rgba(239, 68, 68, 0.25); }
        .ikg-miss-group:last-child { border-bottom: none; padding-bottom: 0; }
        .ikg-miss-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ikg-miss-action { font-size: 11px; color: var(--text-muted); }
        .ikg-legend { margin: 8px 32px 12px; font-size: 11px; color: var(--text-muted); }
        .ikg-legend summary { cursor: pointer; user-select: none; width: max-content; }
        .ikg-legend summary:hover, .ikg-legend summary:focus-visible { color: var(--text-main); outline: none; }
        .ikg-legend-body { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 8px; align-items: center; }
        .ikg-legend-body > span { display: inline-flex; align-items: center; gap: 5px; }
        .ikg-legend-swatch { display: inline-block; width: 16px; height: 10px; border-radius: 3px; }
        .dm-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 2px; }
        .dm-header-left { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1; }
        .dm-date-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
        .dm-date-title { font-size: 16px; font-weight: 700; color: var(--text-main); font-variant-numeric: tabular-nums; letter-spacing: -0.2px; }
        .dm-day-name { font-size: 12px; font-weight: 500; color: var(--text-muted); }
        .dm-override-badge { font-size: 9.5px; padding: 2px 6px; border-radius: 4px; font-weight: 700; background: rgba(245, 158, 11, 0.15); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.35); display: none; }
        .dm-pill-group { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .dm-close-btn { background: transparent; border: none; color: var(--text-muted); font-size: 18px; line-height: 1; width: 26px; height: 26px; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.15s ease; padding: 0; flex-shrink: 0; margin-top: -2px; margin-right: -4px; }
        .dm-close-btn:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-main); }

        .dm-day-notes { display: none; flex-direction: column; gap: 6px; margin-bottom: 2px; }
        .dm-note { display: flex; gap: 8px; align-items: flex-start; font-size: 11.5px; line-height: 1.35; color: var(--text-main); background: rgba(255, 255, 255, 0.03); border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; }
        .dm-note div div { color: var(--text-muted); font-size: 10.5px; margin-top: 1px; }
        .dm-note--warn { border-color: rgba(245, 158, 11, 0.35); background: rgba(245, 158, 11, 0.08); }
        .dm-note--bad { border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.08); }
        .dm-note--event { border-color: rgba(59, 130, 246, 0.35); background: rgba(59, 130, 246, 0.08); }
        .dm-note--pto { border-color: rgba(139, 92, 246, 0.35); background: rgba(139, 92, 246, 0.08); }
        
        .dm-overview-card { background: var(--bg-base); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
        .dm-punch-row { display: flex; align-items: center; justify-content: space-between; }
        .dm-punch-pod { display: flex; flex-direction: column; gap: 2px; }
        .dm-punch-label { font-size: 9px; font-weight: 700; color: var(--text-muted); letter-spacing: 0.08em; text-transform: uppercase; }
        .dm-punch-val { font-size: 16px; font-weight: 700; color: var(--text-main); font-variant-numeric: tabular-nums; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; letter-spacing: -0.2px; }
        .dm-punch-sep { color: var(--border); font-size: 14px; font-weight: 300; margin: 0 4px; user-select: none; }
        .dm-metrics-row { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; border-top: 1px solid rgba(255, 255, 255, 0.06); font-size: 12px; }
        .dm-metrics-label { color: var(--text-muted); font-size: 11.5px; }
        .dm-metrics-label b { color: var(--text-main); font-weight: 600; }
        .dm-metrics-flex { font-size: 12px; font-weight: 700; }
        .dm-metrics-flex.good { color: var(--success); }
        .dm-metrics-flex.bad { color: var(--danger); }
        .dm-punctuality-row { font-size: 11px; display: flex; align-items: center; gap: 5px; }

        .dm-ignore-card { display: flex; align-items: center; justify-content: space-between; background: rgba(255, 255, 255, 0.02); border: 1px solid var(--border); border-radius: 10px; padding: 9px 12px; cursor: pointer; user-select: none; transition: all 0.15s ease; }
        .dm-ignore-card:hover { background: rgba(255, 255, 255, 0.04); border-color: rgba(255, 255, 255, 0.15); }
        .dm-ignore-card.is-ignored { background: rgba(239, 68, 68, 0.08); border-color: rgba(239, 68, 68, 0.4); }
        .dm-ignore-card input { width: 16px; height: 16px; accent-color: var(--danger); cursor: pointer; margin: 0; }
        .dm-ignore-content { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
        .dm-ignore-title { font-size: 11.5px; font-weight: 600; color: var(--text-main); }
        .dm-ignore-card.is-ignored .dm-ignore-title { color: var(--danger); }
        .dm-ignore-sub { font-size: 10.5px; color: var(--text-muted); }

        .dm-override-details { margin-top: 2px; border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 8px; }
        .dm-override-details summary { font-size: 11px; color: var(--text-muted); cursor: pointer; font-weight: 500; user-select: none; transition: color 0.15s; }
        .dm-override-details summary:hover { color: var(--text-main); }
        .dm-override-body { margin-top: 8px; background: var(--bg-base); padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); }
        .dm-override-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        .dm-override-grid label { font-size: 9px; color: var(--text-muted); text-transform: uppercase; font-weight: 700; margin-bottom: 4px; display: block; }
        .dm-override-grid input { padding: 5px 7px; font-size: 12px; width: 100%; box-sizing: border-box; }
        .dm-calc-preview { font-size: 10.5px; color: var(--primary); margin-top: 6px; text-align: right; font-weight: 600; min-height: 14px; font-family: monospace; }
        .dm-btn-remove { width: 100%; margin-top: 6px; background: transparent; border: 1px solid var(--danger); color: var(--danger); padding: 5px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; cursor: pointer; transition: 0.15s; }
        .dm-btn-remove:hover { background: var(--danger-bg); }
        .ikg-sd-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
        .ikg-sd-row { display: grid; grid-template-columns: 110px 1fr auto; gap: 12px; font-size: 12.5px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-surface); }
        .ikg-sd-row.is-past { opacity: 0.55; }
        .ikg-sd-rule { color: var(--primary-hover); font-family: monospace; font-size: 11.5px; }
        .ikg-planned { display: flex; flex-direction: column; gap: 1px; margin-top: auto; border: 1px dashed rgba(139, 92, 246, 0.45); border-radius: 6px; padding: 5px 6px; background: rgba(139, 92, 246, 0.05); }
        .ikg-planned-label { font-size: 8.5px; font-weight: 800; letter-spacing: 0.1em; color: var(--pto); opacity: 0.85; }
        .ikg-planned-times { font-family: monospace; font-size: 10.5px; color: var(--text-main); letter-spacing: -0.3px; white-space: nowrap; }
        .ikg-planned-times span { color: var(--text-muted); }

        .ikg-cal-title { display: flex; align-items: center; gap: 12px; min-width: 0; }
        .ikg-cal-today { font: inherit; font-size: 12px; font-weight: 700; letter-spacing: 0; color: var(--primary); background: var(--primary-glow); border: 1px solid rgba(59, 130, 246, 0.4); border-radius: 999px; padding: 4px 12px; cursor: pointer; transition: all 0.15s ease; }
        .ikg-cal-today:hover, .ikg-cal-today:focus-visible { color: #fff; background: var(--primary); border-color: var(--primary); outline: none; }
        .ikg-cal-today.hidden { display: none; }
        .ikg-focus-chip { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--pto); background: var(--pto-bg); border: 1px solid rgba(139, 92, 246, 0.4); border-radius: 999px; padding: 4px 6px 4px 12px; letter-spacing: 0; white-space: nowrap; }
        .ikg-focus-chip button { font: inherit; font-size: 11px; color: var(--text-main); background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; cursor: pointer; }
        .ikg-focus-chip button:hover, .ikg-focus-chip button:focus-visible { border-color: var(--pto); outline: none; }

        .ikg-pto-pane .ikg-pto-item:hover,
        .ikg-ot-pane .ikg-ot-item:hover,
        .ikg-pto-row:hover,
        .ikg-pto-hero:hover {
            position: relative !important;
            z-index: 1000 !important;
        }
        .ikg-pto-pane .ikg-fast-tt::after,
        .ikg-ot-pane .ikg-fast-tt::after {
            bottom: auto !important;
            top: 100% !important;
            margin: 6px 0 0 0 !important;
            left: 0 !important;
            transform: translateY(-4px) !important;
            text-align: left !important;
            max-width: 440px !important;
            min-width: 280px !important;
            width: max-content !important;
            white-space: pre-line !important;
            line-height: 1.45 !important;
            z-index: 999999 !important;
            border: 1px solid var(--border) !important;
            box-shadow: 0 16px 36px rgba(0, 0, 0, 0.95), 0 0 0 1px rgba(255, 255, 255, 0.06) !important;
        }
        .ikg-pto-pane .ikg-fast-tt:hover::after,
        .ikg-ot-pane .ikg-fast-tt:hover::after {
            transform: translateY(0) !important;
            opacity: 1 !important;
            visibility: visible !important;
        }
        .ikg-pto-pane { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); width: 100%; height: 100%; overflow: hidden; }
        .ikg-pto-col { overflow-y: auto; padding: 24px 28px; display: flex; flex-direction: column; gap: 14px; }
        .ikg-pto-col--balances { border-right: 1px solid var(--border); background: var(--bg-base); }
        .ikg-pto-col--list { background: var(--bg-surface); gap: 18px; padding-bottom: 80px !important; }
        .ikg-pto-head { display: flex; align-items: center; gap: 10px; font-size: 11px; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.1em; }
        .ikg-pto-synced { margin-left: auto; text-transform: none; letter-spacing: 0; font-weight: 500; }
        .ikg-pto-synced.is-stale { color: var(--warn); }
        .ikg-pto-sync { background: none; border: 1px solid var(--border); color: var(--text-muted); border-radius: 6px; width: 26px; height: 26px; cursor: pointer; font-size: 14px; line-height: 1; }
        .ikg-pto-sync:hover, .ikg-pto-sync:focus-visible { color: var(--text-main); border-color: var(--primary); outline: none; }

        .ikg-pto-hero { background: linear-gradient(135deg, rgba(139, 92, 246, 0.16), rgba(139, 92, 246, 0.04)); border: 1px solid rgba(139, 92, 246, 0.35); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; gap: 10px; cursor: help; }
        .ikg-pto-hero-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
        .ikg-pto-hero-name { font-size: 13px; font-weight: 700; color: var(--text-main); }
        .ikg-pto-hero-num { font-size: 40px; font-weight: 800; letter-spacing: -0.03em; line-height: 1; color: var(--text-main); }
        .ikg-pto-hero-num small { font-size: 14px; font-weight: 600; color: var(--text-muted); letter-spacing: 0; }
        .ikg-pto-sub { font-size: 12px; color: var(--text-muted); }
        .is-negative { color: var(--danger) !important; }
        .ikg-pto-end { font-size: 11px; color: var(--text-muted); white-space: nowrap; }
        .ikg-pto-end--soon { color: var(--warn); font-weight: 700; }
        .ikg-pto-end--urgent { color: var(--danger); font-weight: 700; }

        .ikg-pto-bar { display: block; height: 6px; border-radius: 3px; background: rgba(148, 163, 184, 0.15); overflow: hidden; }
        .ikg-pto-bar > span { display: block; height: 100%; background: var(--pto); border-radius: 3px; }
        .ikg-pto-bar--none { visibility: hidden; }

        .ikg-pto-rows { display: flex; flex-direction: column; }
        .ikg-pto-row { display: grid; grid-template-columns: 96px 92px minmax(40px, 1fr) auto; grid-template-areas: "name num bar end" ". . used used"; column-gap: 12px; row-gap: 2px; align-items: center; padding: 10px 4px; border-bottom: 1px solid var(--border); cursor: help; }
        .ikg-pto-row:last-child { border-bottom: none; }
        .ikg-pto-row:hover { background: rgba(148, 163, 184, 0.04); }
        .ikg-pto-row-name { grid-area: name; font-size: 13px; font-weight: 600; color: var(--text-main); }
        .ikg-pto-row-num { grid-area: num; font-size: 15px; font-weight: 800; color: var(--text-main); display: flex; align-items: baseline; gap: 6px; white-space: nowrap; }
        .ikg-pto-row-num small { font-size: 10.5px; font-weight: 500; color: var(--text-muted); }
        .ikg-pto-row .ikg-pto-bar { grid-area: bar; }
        .ikg-pto-row .ikg-pto-end { grid-area: end; }
        .ikg-pto-row-used { grid-area: used; font-size: 11px; color: var(--text-muted); }
        .ikg-pto-usedup { font-size: 11.5px; color: var(--text-muted); opacity: 0.75; padding: 0 4px; }

        .ikg-pto-chips { display: flex; flex-wrap: wrap; gap: 6px; }
        .ikg-pto-chip { font: inherit; font-size: 11.5px; font-weight: 600; color: var(--text-muted); background: var(--bg-base); border: 1px solid var(--border); border-radius: 999px; padding: 4px 12px; cursor: pointer; transition: all 0.15s ease; }
        .ikg-pto-chip:hover, .ikg-pto-chip:focus-visible { color: var(--text-main); border-color: var(--pto); outline: none; }
        .ikg-pto-chip.active { color: #fff; background: var(--pto); border-color: var(--pto); }
        .ikg-pto-section { display: flex; flex-direction: column; gap: 4px; }
        .ikg-pto-section-title { font-size: 10.5px; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.1em; margin: 0 0 4px 4px; }
        .ikg-pto-section-title span { margin-left: 4px; opacity: 0.6; }

        .ikg-pto-item { font: inherit; text-align: left; width: 100%; display: grid; grid-template-columns: 104px 84px minmax(0, 1fr) 44px 86px 12px; align-items: center; column-gap: 10px; row-gap: 2px; padding: 9px 12px; background: var(--bg-base); border: 1px solid var(--border); border-radius: 10px; color: var(--text-main); cursor: pointer; transition: border-color 0.15s ease, background 0.15s ease, transform 0.15s ease; }
        .ikg-pto-item:hover, .ikg-pto-item:focus-visible { border-color: var(--pto); background: rgba(139, 92, 246, 0.07); outline: none; }
        .ikg-pto-item:active { transform: scale(0.995); }
        .ikg-pto-pane .ikg-pto-item { border: 1px solid var(--border); }
        .ikg-pto-pane .ikg-pto-item.is-pending { border-style: dashed; border-color: rgba(139, 92, 246, 0.5); }
        .ikg-pto-pane .ikg-pto-item:hover, .ikg-pto-pane .ikg-pto-item:focus-visible { border-color: var(--pto); }
        .ikg-pto-item-range { font-size: 13px; font-weight: 700; white-space: nowrap; }
        .ikg-pto-item-type { font-size: 11.5px; font-weight: 600; color: var(--pto); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ikg-pto-item-window { font-size: 11.5px; color: var(--text-muted); font-family: monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ikg-pto-item-total { font-size: 12.5px; font-weight: 700; text-align: right; white-space: nowrap; }
        .ikg-pto-item-rel { font-size: 11px; color: var(--text-muted); text-align: right; white-space: nowrap; }
        .ikg-pto-item-go { color: var(--text-muted); font-size: 16px; line-height: 1; }
        .ikg-pto-item:hover .ikg-pto-item-go, .ikg-pto-item:focus-visible .ikg-pto-item-go { color: var(--pto); }
        .ikg-pto-item-desc { grid-column: 2 / -2; font-size: 11px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ikg-pto-more { font: inherit; font-size: 11.5px; font-weight: 600; color: var(--primary); background: none; border: none; cursor: pointer; padding: 6px 4px; text-align: left; }
        .ikg-pto-more:hover, .ikg-pto-more:focus-visible { text-decoration: underline; outline: none; }

        .ikg-pto-empty { font-size: 12.5px; color: var(--text-muted); border: 1px dashed var(--border); border-radius: 10px; padding: 16px; text-align: center; }
        .ikg-pto-onboard { grid-column: 1 / -1; margin: auto; max-width: 360px; display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; font-size: 13px; color: var(--text-muted); line-height: 1.5; }
        .ikg-pto-onboard-title { font-size: 18px; font-weight: 700; color: var(--text-main); }
        .ikg-pto-cta { font: inherit; font-weight: 700; font-size: 13px; color: #fff; background: var(--pto); border: none; border-radius: 8px; padding: 9px 20px; cursor: pointer; }
        .ikg-pto-cta:hover, .ikg-pto-cta:focus-visible { filter: brightness(1.1); outline: 2px solid rgba(139, 92, 246, 0.5); outline-offset: 2px; }

        @keyframes ikgOtFocusPulse {
            0%, 100% { box-shadow: inset 0 0 0 rgba(252, 132, 3, 0.7), 0 0 0 rgba(252, 132, 3, 0.7); }
            50% { box-shadow: inset 0 0 16px rgba(252, 132, 3, 0.55), 0 0 22px rgba(252, 132, 3, 0.85); }
        }
        .ikg-day.ikg-day--ot-focus { animation: ikgOtFocusPulse 1.2s ease-in-out 3; border: 1px solid var(--ot) !important; background: rgba(252, 132, 3, 0.1); z-index: 6; }

        .ikg-ot-pane { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); width: 100%; height: 100%; overflow: hidden; }
        .ikg-ot-col { overflow-y: auto; padding: 24px 28px; display: flex; flex-direction: column; gap: 14px; }
        .ikg-ot-col--summary { border-right: 1px solid var(--border); background: var(--bg-base); }
        .ikg-ot-col--list { background: var(--bg-surface); gap: 18px; padding-bottom: 80px !important; }
        .ikg-ot-head { display: flex; align-items: center; gap: 10px; font-size: 11px; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.1em; }
        .ikg-ot-synced { margin-left: auto; text-transform: none; letter-spacing: 0; font-weight: 500; }
        .ikg-ot-synced.is-stale { color: var(--warn); }
        .ikg-ot-sync { background: none; border: 1px solid var(--border); color: var(--text-muted); border-radius: 6px; width: 26px; height: 26px; cursor: pointer; font-size: 14px; line-height: 1; }
        .ikg-ot-sync:hover, .ikg-ot-sync:focus-visible { color: var(--text-main); border-color: var(--primary); outline: none; }

        .ikg-ot-hero { background: linear-gradient(135deg, rgba(252, 132, 3, 0.16), rgba(252, 132, 3, 0.04)); border: 1px solid rgba(252, 132, 3, 0.35); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; gap: 10px; }
        .ikg-ot-hero-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
        .ikg-ot-hero-name { font-size: 13px; font-weight: 700; color: var(--text-main); }
        .ikg-ot-hero-num { font-size: 40px; font-weight: 800; letter-spacing: -0.03em; line-height: 1; color: var(--text-main); }
        .ikg-ot-hero-num small { font-size: 14px; font-weight: 600; color: var(--text-muted); letter-spacing: 0; }
        .ikg-ot-sub { font-size: 12px; color: var(--text-muted); }

        .ikg-ot-chips { display: flex; flex-wrap: wrap; gap: 6px; }
        .ikg-ot-chip { font: inherit; font-size: 11.5px; font-weight: 600; color: var(--text-muted); background: var(--bg-base); border: 1px solid var(--border); border-radius: 999px; padding: 4px 12px; cursor: pointer; transition: all 0.15s ease; }
        .ikg-ot-chip:hover, .ikg-ot-chip:focus-visible { color: var(--text-main); border-color: var(--ot); outline: none; }
        .ikg-ot-chip.active { color: #fff; background: var(--ot); border-color: var(--ot); }

        .ikg-ot-section { display: flex; flex-direction: column; gap: 4px; }
        .ikg-ot-section-title { font-size: 10.5px; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.1em; margin: 0 0 4px 4px; display: flex; align-items: center; justify-content: space-between; }
        .ikg-ot-section-title span { opacity: 0.6; }

        .ikg-ot-item { font: inherit; text-align: left; width: 100%; display: grid; grid-template-columns: 104px 92px minmax(0, 1fr) 52px 14px; align-items: center; column-gap: 10px; row-gap: 2px; padding: 9px 12px; background: var(--bg-base); border: 1px solid var(--border); border-radius: 10px; color: var(--text-main); cursor: pointer; transition: border-color 0.15s ease, background 0.15s ease, transform 0.15s ease; }
        .ikg-ot-item:hover, .ikg-ot-item:focus-visible { border-color: var(--ot); background: rgba(252, 132, 3, 0.07); outline: none; }
        .ikg-ot-item:active { transform: scale(0.995); }
        .ikg-ot-item.is-pending { border-style: dashed; border-color: rgba(252, 132, 3, 0.5); }
        .ikg-ot-item-date { font-size: 13px; font-weight: 700; white-space: nowrap; }
        .ikg-ot-item-type { font-size: 11.5px; font-weight: 600; color: var(--ot); white-space: nowrap; }
        .ikg-ot-item-stepper { font-size: 11.5px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ikg-ot-item-stepper.is-approved { color: var(--success); }
        .ikg-ot-item-hrs { font-size: 12.5px; font-weight: 700; text-align: right; white-space: nowrap; color: var(--ot); }
        .ikg-ot-item.is-pending .ikg-ot-item-hrs { color: var(--warn); }
        .ikg-ot-item-go { color: var(--text-muted); font-size: 16px; line-height: 1; text-align: center; }
        .ikg-ot-item:hover .ikg-ot-item-go { color: var(--ot); }
        .ikg-ot-item-desc { grid-column: 2 / -2; font-size: 11px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ikg-ot-empty { font-size: 12.5px; color: var(--text-muted); border: 1px dashed var(--border); border-radius: 10px; padding: 24px; text-align: center; }
        `);

      // --- ACTIVE SHIFT UI RENDERER ---
      const updateActiveShiftUI = () => {
        const appSettings = getSettings();

        const todayReal = new Date();
        const todayStr = toYMD(todayReal);
        const isDismissed =
          localStorage.getItem(`IKG_ALARM_DISMISSED_${todayStr}`) === "true";

        let realMonthBalance = 0;
        const prefixRealMonth = `${todayReal.getFullYear()}-${String(todayReal.getMonth() + 1).padStart(2, "0")}`;
        const snapshot = IKG_DataStore.buildSnapshot();

        for (let i = 1; i < todayReal.getDate(); i++) {
          const dStr = `${prefixRealMonth}-${String(i).padStart(2, "0")}`;
          const evalDay = evaluateDay(IKG_DataStore.getDayContext(dStr, snapshot));
          if (evalDay.isWorkingDay) realMonthBalance = safeFloat(realMonthBalance + evalDay.flexHrs);
        }

        const todaysEval = evaluateDay(IKG_DataStore.getDayContext(todayStr, snapshot));
        const todaysShift = todaysEval.shift;
        const lockedShift = todaysShift.source === "default" ? "Undetermined" : todaysShift.label;
        const isManualShift = todaysShift.source === "manual";
        const lockedShiftDisplay = isManualShift ? `${lockedShift} (Manual)` : lockedShift;
        const lockedShiftTitle = isManualShift
          ? "Manually overridden in Settings. HR Approved."
          : "Determined by your most frequent check-in this month. See Rules tab.";

        let useFlexTodayRaw = localStorage.getItem(`IKG_TODAY_FLEX_${todayStr}`);
        if (useFlexTodayRaw === null)
          useFlexTodayRaw = appSettings.useFlexDef ? "true" : "false";
        const applyFlex = useFlexTodayRaw === "true";
        const flexStr = formatDurFromDec(realMonthBalance, true);

        const decHoursToTodayMs = (dec) => {
          const d = new Date(todayReal);
          d.setHours(0, 0, 0, 0);
          return d.getTime() + Math.round(dec * 60) * 60000;
        };
        let todaysFlexGoal = todaysEval.targetHrs || todaysEval.schedule.span;
        let appliedFlexToday = 0;

        let container = document.getElementById("ikg-active-shift-container");
        if (!container) return;

        if (todaysEval.effStart && !todaysEval.isIgnored) {
          const startMs = todaysEval.effStart;
          const minCheckoutMs = decHoursToTodayMs(todaysEval.schedule.earliestCheckout ?? todaysShift.end);

          if (applyFlex && realMonthBalance > 0) {
            const requiredMs = todaysFlexGoal * 3600000;
            const expectedOutMs = startMs + requiredMs;
            const lateMs = expectedOutMs - minCheckoutMs;

            if (lateMs > 0) {
              const lateHrs = lateMs / 3600000;
              const maxBurnable = Math.min((31 * 60) / 3600, lateHrs); // Cap at 31 mins (covers 30m 59s late arrival)
              appliedFlexToday = Math.min(realMonthBalance, maxBurnable);
              todaysFlexGoal = safeFloat(todaysFlexGoal - appliedFlexToday);
            }
          }

          if (todaysFlexGoal < 0) todaysFlexGoal = 0;
          let targetMs = startMs + todaysFlexGoal * 3600 * 1000;

          if (targetMs < minCheckoutMs) {
            targetMs = minCheckoutMs;
            todaysFlexGoal = (targetMs - startMs) / 3600000;
          }

          const isCompleted = todaysEval.actualHrs >= todaysFlexGoal && todaysEval.actualHrs > 0;
          const gcalStart = new Date(targetMs).toISOString().replace(/[-:]|\.\d{3}/g, "");
          const gcalEnd = new Date(targetMs + 15 * 60000).toISOString().replace(/[-:]|\.\d{3}/g, "");

          if (isCompleted) {
            container.innerHTML = `<div id="ikg-active-shift" style="border-color: var(--success); background: var(--success-bg); padding: 12px 14px; border-radius: 12px;"><div class="ikg-active-header" style="color: var(--success); margin-bottom: 2px;"><span>🎉 Shift Completed</span></div><div style="font-size:11.5px; color: var(--text-main);">Goal reached! Time to disconnect.</div></div>`;
          } else {
            const alarmTime = formatTime(targetMs);
            let flexBadge = "";
            let applyFlexCompactLabel = "";
            let flexTooltipTitle = "";

            if (realMonthBalance > 0) {
              if (applyFlex) {
                if (appliedFlexToday > 0) {
                  const appliedStr = formatDurFromDec(appliedFlexToday, false);
                  flexBadge = `<span class="ikg-fast-tt" data-title="Burned ${appliedStr} of your ${flexStr} total balance to offset late check-in." style="display:inline-block; white-space:nowrap; background:var(--warn); color:#000; padding:1px 5px; border-radius:4px; font-size:9.5px; font-weight:700; cursor:help;">-${appliedStr} Flex</span>`;
                  applyFlexCompactLabel = `Flex (-${appliedStr})`;
                  flexTooltipTitle = `Burned ${appliedStr} of your ${flexStr} balance to offset late check-in.`;
                } else {
                  applyFlexCompactLabel = `Flex (Active)`;
                  flexTooltipTitle = `Flex applied, but no late arrival to offset today.`;
                }
              } else {
                applyFlexCompactLabel = `Apply Flex`;
                flexTooltipTitle = `${flexStr} flex available to offset late arrival.`;
              }
            } else if (realMonthBalance < 0) {
              flexBadge = `<span class="ikg-fast-tt" data-title="You have a deficit this month. Work past 9.0h to reduce it." style="display:inline-block; white-space:nowrap; background:var(--danger); color:#fff; padding:1px 5px; border-radius:4px; font-size:9.5px; font-weight:700; cursor:help;">${flexStr} Deficit</span>`;
              applyFlexCompactLabel = `No Flex`;
              flexTooltipTitle = `You have a ${flexStr} deficit this month.`;
            } else {
              applyFlexCompactLabel = `Flex (0h)`;
              flexTooltipTitle = `No flex balance available.`;
            }

            const checkboxDisabled = realMonthBalance <= 0 ? "disabled" : "";
            const checkboxOpacity = realMonthBalance <= 0 ? "0.5" : "1";

            const spoofBadge = todaysEval.isSpoofed ? `<span class="ikg-fast-tt" data-title="Using Manual Override time" style="font-size:9px; background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); color:var(--warn); padding:1px 4px; border-radius:3px; margin-left:6px; font-weight:700; vertical-align:middle; cursor:help;">✏️ OVR</span>` : '';

            container.innerHTML = `
                        <div id="ikg-active-shift">
                            <div class="ikg-active-header">
                                <div style="color: var(--primary); font-weight: 700; display: flex; align-items: center; gap: 6px; font-size: 13.5px;">
                                    ⏱️ Active Shift
                                </div>
                                <div class="ikg-fast-tt tt-right no-dot" data-title="${lockedShiftTitle}" style="background: rgba(139, 92, 246, 0.12); border: 1px solid rgba(139, 92, 246, 0.3); color: #c4b5fd; padding: 2px 7px; border-radius: 5px; font-size: 10.5px; font-family: monospace; font-weight: 600;">
                                    🔒 ${lockedShiftDisplay}
                                </div>
                            </div>

                            <!-- Hero Target Checkout -->
                            <div style="display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 2px;">
                                <div style="display: flex; align-items: baseline; gap: 6px;">
                                    <span style="font-family: monospace; font-size: 22px; font-weight: 800; color: var(--primary); letter-spacing: -0.5px;">${alarmTime}</span>
                                    ${flexBadge}
                                </div>
                                <span style="font-size: 11px; color: var(--text-muted); font-weight: 600; font-family: monospace;">${todaysFlexGoal.toFixed(2)}h req</span>
                            </div>
                            <div style="font-size: 11px; color: var(--text-muted); margin-bottom: 10px; display: flex; align-items: center; gap: 4px;">
                                <span>In: <b style="font-family: monospace; color: var(--text-main); font-weight: 600;">${formatTime(startMs)}</b></span>${spoofBadge}
                            </div>

                            <!-- Single-Row Unified Controls Strip -->
                            <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 8px;">
                                <label id="ikg-flex-toggle-wrap" class="ikg-fast-tt no-dot" data-title="${escapeAttr(flexTooltipTitle)}" style="display: inline-flex; align-items: center; gap: 5px; cursor: ${realMonthBalance <= 0 ? "not-allowed" : "pointer"}; opacity: ${checkboxOpacity}; user-select: none; margin: 0;">
                                    <input type="checkbox" id="ikg-today-flex" ${applyFlex && realMonthBalance > 0 ? "checked" : ""} ${checkboxDisabled} style="width: 13px; height: 13px; cursor: ${realMonthBalance <= 0 ? "not-allowed" : "pointer"}; accent-color: var(--primary); margin: 0;">
                                    <span style="font-size: 11px; font-weight: 600; color: var(--text-main);">${applyFlexCompactLabel}</span>
                                </label>

                                <div style="display: flex; align-items: center; gap: 5px;">
                                    <div id="alarm-ui-container" style="display: inline-flex;">
                                        <button id="ikg-btn-alarm" data-endms="${targetMs}" class="ikg-toolbar-btn" title="Set browser alarm for ${alarmTime}">⏰ Alarm</button>
                                        <div id="ikg-alarm-active-view" style="display: none; align-items: center; gap: 4px; background: rgba(16,185,129,0.15); border: 1px solid rgba(16,185,129,0.3); border-radius: 6px; padding: 3px 6px;">
                                            <span id="ikg-alarm-status-text" style="font-size: 10.5px; color: var(--success); font-weight: 600;">🔔 Scheduled</span>
                                            <button id="ikg-btn-cancel-alarm" style="background: none; border: none; color: var(--danger); cursor: pointer; font-size: 10px; font-weight: bold; padding: 0 2px;" title="Cancel alarm">✕</button>
                                        </div>
                                    </div>
                                    ${isDismissed ? `<span style="font-size: 10.5px; color: var(--text-muted); font-weight: 600; padding: 3px 6px; background: var(--bg-elevated); border-radius: 5px; border: 1px solid var(--border);">🔕 Off</span>` : ""}
                                    <a href="https://calendar.google.com/calendar/render?action=TEMPLATE&text=Clock+Out+⏰&dates=${gcalStart}/${gcalEnd}&details=Time+to+go+home!" target="_blank" class="ikg-toolbar-btn" title="Export to Google Calendar">📅 GCal</a>
                                    <a href="#" id="ikg-btn-mac-alarm" data-endms="${targetMs}" class="ikg-toolbar-btn" title="Download macOS .ics file">🍏 .ics</a>
                                </div>
                            </div>
                        </div>
                    `;

            const flexToggle = document.getElementById("ikg-today-flex");
            if (flexToggle) {
              flexToggle.addEventListener("change", (e) => {
                localStorage.setItem(
                  `IKG_TODAY_FLEX_${todayStr}`,
                  e.target.checked,
                );
                sessionStorage.removeItem("IKG_ALARM_TARGET");
                updateActiveShiftUI();
              });
            }

            setTimeout(() => {
              const btn = document.getElementById("ikg-btn-alarm");
              if (!btn) return;

              const cachedTarget = sessionStorage.getItem("IKG_ALARM_TARGET");
              if (
                appSettings.autoSetAlarm &&
                window.ikgScheduledTargetMs !== targetMs &&
                cachedTarget !== targetMs.toString()
              ) {
                scheduleAlarms(targetMs, false);
              } else if (
                window.ikgScheduledTargetMs === targetMs ||
                cachedTarget === targetMs.toString()
              ) {
                if (
                  window.ikgAlarmTimeouts.length === 0 &&
                  cachedTarget === targetMs.toString()
                ) {
                  scheduleAlarms(targetMs, true);
                } else {
                  const activeView = document.getElementById(
                    "ikg-alarm-active-view",
                  );
                  const statusText = document.getElementById(
                    "ikg-alarm-status-text",
                  );
                  if (activeView && statusText) {
                    btn.style.display = "none";
                    statusText.innerText = `✅ Scheduled (${formatTime(targetMs)})`;
                    statusText.style.color = "var(--success)";
                    activeView.style.background = "var(--success-bg)";
                    activeView.style.borderColor = "rgba(16, 185, 129, 0.3)";
                    activeView.style.display = "flex";
                  }
                }
              }
            }, 10);
          }
        } else {
          container.innerHTML = "";
        }
      };

      const parseLocalDate = (dateString) => {
        if (!dateString) return null;
        const [y, m, d] = dateString.split("-");
        return new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10));
      };
      const formatDateForInput = (date) => {
        return date
          ? `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`
          : "";
      };

      class IkgDualCal {
        constructor(
          containerId,
          startInputId,
          endInputId,
          startClearId,
          endClearId,
          onRangeChange,
        ) {
          this.container = document.getElementById(containerId);
          this.startInput = document.getElementById(startInputId);
          this.endInput = document.getElementById(endInputId);
          this.startClear = document.getElementById(startClearId);
          this.endClear = document.getElementById(endClearId);
          this.onRangeChange = onRangeChange;

          this.popup = document.createElement("div");
          this.popup.className = "ikg-cal-popup";
          this.container.appendChild(this.popup);

          this.currentMonth = new Date();
          this.rangeStart = null;
          this.rangeEnd = null;
          this.activeTarget = null;

          document.addEventListener("click", (e) => {
            if (
              !e.composedPath().includes(this.popup) &&
              !e.composedPath().includes(this.startInput) &&
              !e.composedPath().includes(this.endInput) &&
              !e.composedPath().includes(this.startClear) &&
              !e.composedPath().includes(this.endClear)
            )
              this.closePopup();
          });

          this.startInput.addEventListener("click", (e) => {
            e.stopPropagation();
            this.openPopup("start");
          });
          this.endInput.addEventListener("click", (e) => {
            e.stopPropagation();
            this.openPopup("end");
          });

          this.startClear.addEventListener("click", (e) => {
            e.stopPropagation();
            this.rangeStart = null;
            this.startInput.value = "";
            this.startClear.style.display = "none";
            this.onRangeChange();
          });
          this.endClear.addEventListener("click", (e) => {
            e.stopPropagation();
            this.rangeEnd = null;
            this.endInput.value = "";
            this.endClear.style.display = "none";
            this.onRangeChange();
          });

          this.popup.addEventListener("click", (e) => {
            e.stopPropagation();
            const minM =
              globalFirstDate !== "--" ? new Date(globalFirstDate) : new Date();
            minM.setDate(1);
            minM.setHours(0, 0, 0, 0);

            const currM = new Date(
              this.currentMonth.getFullYear(),
              this.currentMonth.getMonth(),
              1,
            );

            if (e.target.closest(".prev")) {
              if (currM <= minM) return;
              this.currentMonth.setMonth(this.currentMonth.getMonth() - 1);
              this.render();
            } else if (e.target.closest(".next")) {
              const nextM = new Date(
                this.currentMonth.getFullYear(),
                this.currentMonth.getMonth() + 1,
                1,
              );
              const today = new Date();
              today.setDate(1);
              today.setHours(0, 0, 0, 0);
              if (nextM > today) return;
              this.currentMonth.setMonth(this.currentMonth.getMonth() + 1);
              this.render();
            } else if (
              e.target.closest(".ikg-cal-day-cell:not(.empty):not(.disabled)")
            ) {
              const dayCell = e.target.closest(".ikg-cal-day-cell");
              const selected = parseLocalDate(dayCell.dataset.date);

              if (this.activeTarget === "start") {
                if (this.rangeEnd && selected > this.rangeEnd) return;
                this.rangeStart = selected;
                this.startInput.value = formatDateForInput(selected);
                this.startClear.style.display = "block";
                if (!this.rangeEnd) this.openPopup("end");
                else this.closePopup();
              } else {
                if (this.rangeStart && selected < this.rangeStart) return;
                this.rangeEnd = selected;
                this.endInput.value = formatDateForInput(selected);
                this.endClear.style.display = "block";
                this.closePopup();
              }
              this.onRangeChange();
            }
          });
        }
        openPopup(target) {
          this.activeTarget = target;
          this.startInput.classList.toggle("active", target === "start");
          this.endInput.classList.toggle("active", target === "end");
          this.currentMonth =
            target === "start" && this.rangeStart
              ? new Date(this.rangeStart)
              : target === "end" && this.rangeEnd
                ? new Date(this.rangeEnd)
                : new Date();
          this.render();
          this.popup.classList.add("active");
        }
        closePopup() {
          this.popup.classList.remove("active");
          this.startInput.classList.remove("active");
          this.endInput.classList.remove("active");
        }
        render() {
          const y = this.currentMonth.getFullYear(),
            m = this.currentMonth.getMonth(),
            next = new Date(y, m + 1, 1);
          this.popup.innerHTML = `${this.buildMonth(y, m, true)}${this.buildMonth(next.getFullYear(), next.getMonth(), false)}`;
          this.updateSelectionUI();
        }
        buildMonth(year, month, isLeft) {
          const firstDay = new Date(year, month, 1).getDay(),
            daysInMonth = new Date(year, month + 1, 0).getDate();
          const today = new Date();
          today.setHours(23, 59, 59, 999);
          let daysHtml = "";
          for (let i = 0; i < firstDay; i++)
            daysHtml += `<div class="ikg-cal-day-cell empty"></div>`;
          for (let i = 1; i <= daysInMonth; i++) {
            const c = new Date(year, month, i),
              dStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(i).padStart(2, "0")}`;
            daysHtml += `<div class="ikg-cal-day-cell ${c > today ? "disabled" : ""}" data-date="${dStr}">${i}</div>`;
          }
          const prevBtn = isLeft
            ? '<button class="ikg-cal-btn prev">❮</button>'
            : '<div class="ikg-cal-btn-placeholder"></div>';
          const nextBtn = !isLeft
            ? '<button class="ikg-cal-btn next">❯</button>'
            : '<div class="ikg-cal-btn-placeholder"></div>';
          return `
                <div class="ikg-cal-month">
                    <div class="ikg-cal-header-popup">${prevBtn}<span class="ikg-cal-month-title">${year} / ${String(month + 1).padStart(2, "0")}</span>${nextBtn}</div>
                    <div class="ikg-cal-weekdays"><div>Su</div><div>Mo</div><div>Tu</div><div>We</div><div>Th</div><div>Fr</div><div>Sa</div></div>
                    <div class="ikg-cal-days">${daysHtml}</div>
                </div>`;
        }
        updateSelectionUI() {
          const st = this.rangeStart ? this.rangeStart.getTime() : null,
            et = this.rangeEnd ? this.rangeEnd.getTime() : null;
          this.popup
            .querySelectorAll(".ikg-cal-day-cell:not(.empty)")
            .forEach((el) => {
              const ct = parseLocalDate(el.dataset.date).getTime();
              el.classList.remove("start-date", "end-date", "in-range");
              if (st && ct === st) el.classList.add("start-date");
              if (et && ct === et) el.classList.add("end-date");
              if (st && et && ct > st && ct < et) el.classList.add("in-range");
            });
        }
      }

      let statsCalInstance = null;
      let auditCalInstance = null;

      // --- PTO TAB: balances, request list, jump-to-date focus ---
      const PTO_FOCUS_MS = 3600;
      const PTO_CHIP_MS = 8000;
      const PTO_TAKEN_PREVIEW = 10;
      const STALE_SYNC_MS = 24 * 3600 * 1000;
      const holidayFailedYears = new Set();
      let ptoFocus = null;
      let ptoTypeFilter = "all";
      const ptoExpandedYears = new Set();
      const ptoItemsById = new Map();

      const readDeelStore = (key) => {
        try {
          return JSON.parse(localStorage.getItem(key) || "null");
        } catch (e) {
          return null;
        }
      };
      const formatYmd = (ymd, withYear = false) =>
        new Date(`${ymd}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
      const formatSyncedAgo = (syncedAt) => {
        const ageMs = Date.now() - syncedAt;
        if (ageMs < STALE_SYNC_MS) return `synced ${formatTime(syncedAt)}`;
        const days = Math.floor(ageMs / STALE_SYNC_MS);
        return `synced ${days} day${days > 1 ? "s" : ""} ago`;
      };
      const balanceRowName = (name) => name.replace(/\s+Leave$/, "");
      const bookedFor = (balance, items) =>
        items.filter((i) => i.fullType === balance.fullName).reduce((sum, i) => sum + i.total, 0);

      const balanceTooltip = (b, booked, pending) => {
        const amt = (n) => IkgWorkRules.formatBalance(n, b.unit);
        const allowanceParts = [
          b.carryoverTotal > 0 ? `+ ${amt(b.carryoverTotal)} carryover` : "",
          b.adjusted ? `adjusted ${amt(b.adjusted)}` : "",
        ].filter(Boolean);
        const allowanceLine = b.hasBar
          ? allowanceParts.length
            ? `Allowance ${amt(b.allowance)} (${amt(b.total)} ${allowanceParts.join(", ")})`
            : `Allowance ${amt(b.allowance)}`
          : "";
        const carryoverLine =
          b.carryoverRemaining > 0
            ? `Carryover ${amt(b.carryoverRemaining)} left${b.carryoverTotal > b.carryoverRemaining ? ` of ${amt(b.carryoverTotal)}` : ""}${b.carryoverExpiresOn ? `, expires ${formatYmd(b.carryoverExpiresOn, true)}` : ""}`
            : b.carryoverTotal > 0
              ? `Carryover ${amt(b.carryoverTotal)} (${amt(b.carryoverUsed)} used${b.carryoverExpired > 0 ? `, ${amt(b.carryoverExpired)} expired` : ""}, 0 left)`
              : "";
        return [
          b.fullName,
          `Left ${amt(b.available)} (Deel's balance)${b.isNegative ? " · overdrawn" : ""}`,
          allowanceLine,
          `Used ${amt(b.used)}${b.carryoverUsed > 0 ? ` (${amt(b.carryoverUsed)} from carryover)` : ""}`,
          booked > 0 ? `Booked ahead ${amt(booked)}` : "",
          pending > 0 ? `Awaiting approval ${amt(pending)}` : "",
          b.expired > 0 ? `Expired ${amt(b.expired)}` : "",
          carryoverLine,
          b.isAccrual ? "Accrues over time" : "",
          `Period ${formatYmd(b.periodStart, true)} – ${formatYmd(b.periodEnd, true)}`,
        ].filter(Boolean).join("\n");
      };

      const expiryHtml = (b) => {
        if (b.expiryCue === "none") return `<span class="ikg-pto-end">ends ${formatYmd(b.expiresOn)}</span>`;
        return `<span class="ikg-pto-end ikg-pto-end--${b.expiryCue}">use by ${formatYmd(b.expiresOn)} · ${b.daysUntilExpiry}d</span>`;
      };
      const barHtml = (b) =>
        `<span class="ikg-pto-bar${b.hasBar ? "" : " ikg-pto-bar--none"}"><span style="width:${Math.round(b.usedPct * 100)}%"></span></span>`;
      const usedText = (b) => (b.hasBar ? `${IkgWorkRules.formatAmount(b.used)} of ${IkgWorkRules.formatAmount(b.allowance)} used` : `${IkgWorkRules.formatAmount(b.used)} used`);
      const carryoverSubText = (b) => {
        if (b.carryoverRemaining > 0) return `${IkgWorkRules.formatBalance(b.carryoverRemaining, b.unit)} carryover left`;
        if (b.carryoverTotal > 0) return `+${IkgWorkRules.formatBalance(b.carryoverTotal, b.unit)} carryover`;
        return "";
      };
      const aheadText = (b, booked, pending) =>
        [booked > 0 ? `${IkgWorkRules.formatBalance(booked, b.unit)} booked` : "", pending > 0 ? `${IkgWorkRules.formatBalance(pending, b.unit)} pending` : ""]
          .filter(Boolean)
          .join(" · ");

      const heroBalanceHtml = (b, booked, pending) => `
        <section class="ikg-pto-hero ikg-fast-tt no-dot" data-title="${escapeAttr(balanceTooltip(b, booked, pending))}">
          <div class="ikg-pto-hero-top"><span class="ikg-pto-hero-name">${IkgWorkRules.ptoKindOf(b.fullName).icon} ${escapeAttr(b.name)}</span>${expiryHtml(b)}</div>
          <div class="ikg-pto-hero-num${b.isNegative ? " is-negative" : ""}">${IkgWorkRules.formatBalance(b.available, b.unit)}<small> left${b.daysEquivalent !== null ? ` · ≈${IkgWorkRules.formatAmount(b.daysEquivalent)} d` : ""}</small></div>
          ${barHtml(b)}
          <div class="ikg-pto-sub">${[usedText(b), carryoverSubText(b), aheadText(b, booked, pending)].filter(Boolean).join(" · ")}</div>
        </section>`;

      const balanceRowHtml = (b, booked, pending) => `
        <div class="ikg-pto-row ikg-fast-tt no-dot" data-title="${escapeAttr(balanceTooltip(b, booked, pending))}">
          <span class="ikg-pto-row-name">${IkgWorkRules.ptoKindOf(b.fullName).icon} ${escapeAttr(balanceRowName(b.name))}</span>
          <span class="ikg-pto-row-num${b.isNegative ? " is-negative" : ""}">${IkgWorkRules.formatBalance(b.available, b.unit)}${b.daysEquivalent !== null ? `<small>≈${IkgWorkRules.formatAmount(b.daysEquivalent)} d</small>` : ""}</span>
          ${barHtml(b)}
          <span class="ikg-pto-row-used">${[usedText(b), carryoverSubText(b), aheadText(b, booked, pending)].filter(Boolean).join(" · ")}</span>
          ${expiryHtml(b)}
        </div>`;

      const balancesHtml = (balances, groups, hasStore) => {
        if (!hasStore) return `<div class="ikg-pto-empty">Balances unavailable — sync Deel to load them.</div>`;
        if (!balances.length) return `<div class="ikg-pto-empty">Deel returned no visible leave balances.</div>`;
        const ahead = [...groups.ongoing, ...groups.upcoming];
        const withTotals = (b) => [b, bookedFor(b, ahead), bookedFor(b, groups.pending)];
        const hero = IkgWorkRules.pickHeroBalance(balances);
        const rest = balances.filter((b) => b !== hero);
        const usedUp = rest.filter((b) => b.available === 0);
        const rows = rest.filter((b) => b.available !== 0);
        return [
          hero ? heroBalanceHtml(...withTotals(hero)) : "",
          rows.length ? `<div class="ikg-pto-rows">${rows.map((b) => balanceRowHtml(...withTotals(b))).join("")}</div>` : "",
          usedUp.length ? `<div class="ikg-pto-usedup">Used up: ${usedUp.map((b) => `${IkgWorkRules.ptoKindOf(b.fullName).icon} ${escapeAttr(b.name)}`).join(", ")}</div>` : "",
        ].join("");
      };

      const ptoItemTooltip = (i) => i.description || "";

      const ptoItemHtml = (i) => `
        <button type="button" class="ikg-pto-item${i.isPending ? " is-pending" : ""}" data-pto-focus="${escapeAttr(i.id)}" data-full-title="${escapeAttr(ptoItemTooltip(i))}">
          <span class="ikg-pto-item-range">${i.rangeLabel}</span>
          <span class="ikg-pto-item-type">${IkgWorkRules.ptoKindOf(i.fullType).icon} ${escapeAttr(balanceRowName(i.type))}</span>
          <span class="ikg-pto-item-window">${escapeAttr(i.windowLabel)}</span>
          <span class="ikg-pto-item-total">${i.totalLabel}</span>
          <span class="ikg-pto-item-rel">${i.relativeLabel}</span>
          <span class="ikg-pto-item-go">›</span>
          ${i.description ? `<span class="ikg-pto-item-desc">${escapeAttr(i.description)}</span>` : ""}
        </button>`;

      const ptoSectionHtml = (title, items) =>
        items.length ? `<div class="ikg-pto-section"><div class="ikg-pto-section-title">${title}</div>${items.map(ptoItemHtml).join("")}</div>` : "";

      const takenSectionsHtml = (taken) => {
        const years = [...new Set(taken.map((i) => i.year))].sort((a, b) => b - a);
        return years
          .map((year) => {
            const items = taken.filter((i) => i.year === year);
            const shown = ptoExpandedYears.has(year) ? items : items.slice(0, PTO_TAKEN_PREVIEW);
            const more = items.length - shown.length;
            const moreBtn = more > 0 ? `<button type="button" class="ikg-pto-more" data-pto-more="${year}">Show ${more} more</button>` : "";
            return `<div class="ikg-pto-section"><div class="ikg-pto-section-title">Taken · ${year} <span>${items.length}</span></div>${shown.map(ptoItemHtml).join("")}${moreBtn}</div>`;
          })
          .join("");
      };

      const ptoListHtml = (groups) => {
        const all = [...groups.ongoing, ...groups.upcoming, ...groups.pending, ...groups.taken];
        if (!all.length) return `<div class="ikg-pto-empty">No PTO requests yet.</div>`;
        const types = [...new Set(all.map((i) => i.type))];
        if (!types.includes(ptoTypeFilter)) ptoTypeFilter = "all";
        const keep = (items) => (ptoTypeFilter === "all" ? items : items.filter((i) => i.type === ptoTypeFilter));
        const chip = (value, label) =>
          `<button type="button" class="ikg-pto-chip${ptoTypeFilter === value ? " active" : ""}" data-pto-filter="${escapeAttr(value)}">${escapeAttr(label)}</button>`;
        const chips = types.length >= 2 ? `<div class="ikg-pto-chips">${chip("all", "All")}${types.map((t) => chip(t, `${IkgWorkRules.ptoKindOf(t).icon} ${balanceRowName(t)}`)).join("")}</div>` : "";
        return [
          chips,
          ptoSectionHtml("Ongoing", keep(groups.ongoing)),
          ptoSectionHtml("Upcoming", keep(groups.upcoming)),
          ptoSectionHtml("Awaiting approval", keep(groups.pending)),
          takenSectionsHtml(keep(groups.taken)),
        ].join("");
      };

      function renderPtoTab() {
        const pane = document.getElementById("ikg-pto-pane");
        if (!pane) return;
        const todayStr = toYMD(new Date());
        const balanceStore = readDeelStore(DEEL_BALANCES_KEY);
        const listStore = readDeelStore(DEEL_PTO_LIST_KEY);
        const syncButton = `<button type="button" class="ikg-pto-sync" data-pto-sync="1" title="Sync Deel now">↻</button>`;

        if (!balanceStore && !listStore) {
          pane.innerHTML = `
            <div class="ikg-pto-onboard">
              <div class="ikg-pto-onboard-title">🏝️ Sync to load your PTO</div>
              <div>Balances and approved leave come from Deel. Log in to Deel in this browser if the sync asks for it.</div>
              <button type="button" class="ikg-pto-cta" data-pto-sync="1">Sync now</button>
              ${applicationLinkHtml("leave")}
            </div>`;
          return;
        }

        const balances = IkgWorkRules.summarizeEntitlements(balanceStore, todayStr);
        const groups = IkgWorkRules.groupPtoRequests(listStore?.requests, todayStr);
        ptoItemsById.clear();
        [...groups.ongoing, ...groups.upcoming, ...groups.pending, ...groups.taken].forEach((i) => ptoItemsById.set(i.id, i));

        const syncedAt = Math.min(...[balanceStore?.syncedAt, listStore?.syncedAt].filter(Number.isFinite));
        const isStale = Date.now() - syncedAt > STALE_SYNC_MS;
        pane.innerHTML = `
          <div class="ikg-pto-col ikg-pto-col--balances">
            <div class="ikg-pto-head"><span>Balance</span><span class="ikg-pto-synced${isStale ? " is-stale" : ""}">${Number.isFinite(syncedAt) ? formatSyncedAgo(syncedAt) : ""}</span>${syncButton}</div>
            ${balancesHtml(balances, groups, !!balanceStore)}
          </div>
          <div class="ikg-pto-col ikg-pto-col--list">
            <div class="ikg-pto-head"><span>Requests</span>${applicationLinkHtml("leave")}</div>
            ${ptoListHtml(groups)}
          </div>`;
      }

      const bindPtoPaneEvents = ({ onJump, onBack }) => {
        const pane = document.getElementById("ikg-pto-pane");
        pane?.addEventListener("click", (e) => {
          const target = e.target.closest("[data-pto-focus], [data-pto-filter], [data-pto-more], [data-pto-sync]");
          if (!target) return;
          if (target.dataset.ptoFocus) {
            const item = ptoItemsById.get(target.dataset.ptoFocus);
            if (item) onJump(item);
          } else if (target.dataset.ptoFilter) {
            ptoTypeFilter = target.dataset.ptoFilter;
            renderPtoTab();
          } else if (target.dataset.ptoMore) {
            ptoExpandedYears.add(Number(target.dataset.ptoMore));
            renderPtoTab();
          } else {
            document.getElementById("ikg-btn-fetch")?.click();
          }
        });
        document.getElementById("ikg-cal-focus-chip")?.addEventListener("click", (e) => {
          if (e.target.closest("[data-pto-back]")) onBack();
          if (e.target.closest("[data-ot-back]")) document.getElementById("tab-overtime")?.click();
        });
      };

      let otFocus = null;
      let otStatusFilter = "all";
      const otExpandedYears = new Set();
      const otItemsById = new Map();

      const focusOtItem = (item) => {
        const [y, m] = item.date.split("-").map(Number);
        currentViewYear = y;
        currentViewMonth = m;
        const now = Date.now();
        ptoFocus = null;
        otFocus = {
          date: item.date,
          month: item.date.slice(0, 7),
          label: `${item.date} (+${IkgWorkRules.formatAmount(item.hours)}h)`,
          glowUntil: now + PTO_FOCUS_MS,
          chipUntil: now + PTO_CHIP_MS,
        };
        setTimeout(() => renderFocusChip(activePtoFocus(`${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`), activeOtFocus(`${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`)), PTO_CHIP_MS + 50);
      };

      const focusPtoItem = (item) => {
        const dates = item.focusDates.length ? item.focusDates : [item.first];
        const [y, m] = dates[0].split("-").map(Number);
        currentViewYear = y;
        currentViewMonth = m;
        const now = Date.now();
        otFocus = null;
        ptoFocus = {
          dates: new Set(dates),
          months: new Set(dates.map((d) => d.slice(0, 7))),
          label: item.rangeLabel,
          continuesInto: item.continuesInto,
          glowUntil: now + PTO_FOCUS_MS,
          chipUntil: now + PTO_CHIP_MS,
        };
        setTimeout(() => renderFocusChip(activePtoFocus(`${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`), activeOtFocus(`${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`)), PTO_CHIP_MS + 50);
      };

      const activePtoFocus = (monthStr) => {
        if (ptoFocus && !ptoFocus.months.has(monthStr)) ptoFocus = null;
        return ptoFocus;
      };

      const activeOtFocus = (monthStr) => {
        if (otFocus && otFocus.month !== monthStr) otFocus = null;
        return otFocus;
      };

      const applyPtoFocus = (grid, focus, otFoc) => {
        const now = Date.now();
        if (focus && now <= focus.glowUntil) {
          const cells = [...grid.querySelectorAll(".ikg-day[data-date]")].filter((el) => focus.dates.has(el.dataset.date));
          cells.forEach((el) => el.classList.add("ikg-day--focus"));
          cells[0]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          setTimeout(() => cells.forEach((el) => el.classList.remove("ikg-day--focus")), Math.max(0, focus.glowUntil - now));
        }
        if (otFoc && now <= otFoc.glowUntil) {
          const cell = grid.querySelector(`.ikg-day[data-date="${otFoc.date}"]`);
          if (cell) {
            cell.classList.add("ikg-day--ot-focus");
            cell.scrollIntoView({ block: "nearest", behavior: "smooth" });
            setTimeout(() => cell.classList.remove("ikg-day--ot-focus"), Math.max(0, otFoc.glowUntil - now));
          }
        }
      };

      const renderFocusChip = (focus, otFoc) => {
        const chip = document.getElementById("ikg-cal-focus-chip");
        if (!chip) return;
        const now = Date.now();
        if (otFoc && now <= otFoc.chipUntil) {
          chip.innerHTML = `<span class="ikg-focus-chip" style="color:var(--ot); background:var(--ot-bg); border-color:var(--ot-border);">👺 ${otFoc.label}<button type="button" data-ot-back="1">← Back to Overtime</button></span>`;
          return;
        }
        if (!focus || now > focus.chipUntil) {
          chip.innerHTML = "";
          return;
        }
        const continues = focus.continuesInto.length ? ` · continues in ${focus.continuesInto.map((m) => formatYmd(`${m}-01`).split(" ")[0]).join(", ")}` : "";
        chip.innerHTML = `<span class="ikg-focus-chip">🏝️ ${focus.label}${continues}<button type="button" data-pto-back="1">← Back to PTO</button></span>`;
      };

      const otItemTooltip = (i, showAction = true) => {
        const isPending = i.status === "pending" || i.status === "partially_approved";
        const statusLabel = i.status === "approved" ? "APPROVED" : isPending ? "AWAITING APPROVAL" : (i.status || "").toUpperCase();
        const statusIcon = i.status === "approved" ? "✓" : isPending ? "⏳" : "❌";
        const hrs = "+" + (Number(i.hours) || 0).toFixed(1).replace(/\.0$/, "") + "h";
        const dateStr = i.date ? formatYmd(i.date, true) : "Unknown";
        const divider = "─".repeat(24);

        const lines = [];
        lines.push(`👺 OVERTIME · ${hrs}  [ ${statusIcon} ${statusLabel} ]`);
        lines.push(divider);
        lines.push(`📅 Date: ${dateStr}`);

        if (i.stageSummary) {
          lines.push(divider);
          lines.push(`👥 Approvers:`);
          lines.push(`   ${i.stageSummary}`);
        }

        if (i.description) {
          lines.push(divider);
          lines.push(`📝 Description:`);
          const cleanDesc = i.description
            .replace(/https:\/\/github\.com\/[^\/]+\/[^\/]+\/pull\/(\d+)/g, "#$1")
            .trim();
          lines.push(`   ${cleanDesc}`);
        }

        if (showAction) {
          lines.push(divider);
          lines.push("👆 Click to show on calendar");
        }

        return lines.join("\n");
      };

      const overtimePillHtml = (otItem) => {
        if (!otItem) return "";
        const isPending = otItem.status === "pending" || otItem.status === "partially_approved";
        const tone = isPending ? "ot-pending" : "ot";
        const label = isPending ? `👺⏳ +${IkgWorkRules.formatAmount(otItem.hours)}h` : `👺 +${IkgWorkRules.formatAmount(otItem.hours)}h`;
        return headerPillHtml(tone, label, otItemTooltip(otItem, false));
      };

      const otItemHtml = (i) => {
        const isPending = i.status === "pending" || i.status === "partially_approved";
        const stepperHtml = i.stageSummary ? `<span class="ikg-ot-item-stepper${i.status === "approved" ? " is-approved" : ""}">${i.status === "approved" ? "✓ " : "⏳ "}${escapeAttr(i.stageSummary)}</span>` : `<span class="ikg-ot-item-stepper"></span>`;
        const cleanDesc = i.description
          ? i.description.replace(/https:\/\/github\.com\/[^\/]+\/[^\/]+\/pull\/(\d+)/g, "#$1").trim()
          : "";
        return `
          <button type="button" class="ikg-ot-item${isPending ? " is-pending" : ""}" data-ot-focus="${escapeAttr(i.id)}" data-full-title="${escapeAttr(cleanDesc)}">
            <span class="ikg-ot-item-date">${formatYmd(i.date, true)}</span>
            <span class="ikg-ot-item-type">👺 Overtime</span>
            ${stepperHtml}
            <span class="ikg-ot-item-hrs">+${IkgWorkRules.formatAmount(i.hours)}h</span>
            <span class="ikg-ot-item-go">›</span>
            ${i.description ? `<span class="ikg-ot-item-desc">${escapeAttr(i.description)}</span>` : ""}
          </button>`;
      };

      const otSectionHtml = (title, items) =>
        items.length ? `<div class="ikg-ot-section"><div class="ikg-ot-section-title"><span>${title}</span><span>${items.length}</span></div>${items.map(otItemHtml).join("")}</div>` : "";

      const otApprovedSectionsHtml = (approved) => {
        const years = [...new Set(approved.map((i) => i.year))].sort((a, b) => b - a);
        return years
          .map((year) => {
            const items = approved.filter((i) => i.year === year);
            const shown = otExpandedYears.has(year) ? items : items.slice(0, PTO_TAKEN_PREVIEW);
            const more = items.length - shown.length;
            const moreBtn = more > 0 ? `<button type="button" class="ikg-pto-more" data-ot-more="${year}">Show ${more} more</button>` : "";
            const yearHrs = items.reduce((s, i) => s + (Number(i.hours) || 0), 0);
            return `<div class="ikg-ot-section"><div class="ikg-ot-section-title"><span>Approved · ${year} (+${IkgWorkRules.formatAmount(yearHrs)}h)</span><span>${items.length}</span></div>${shown.map(otItemHtml).join("")}${moreBtn}</div>`;
          })
          .join("");
      };

      const otListHtml = (groups) => {
        const all = [...groups.ongoing, ...groups.pending, ...groups.approved, ...groups.rejected];
        if (!all.length) return `<div class="ikg-ot-empty">👺 No overtime records found in Deel.</div>`;
        const filter = otStatusFilter;
        const keep = (items) => (filter === "all" ? items : items.filter((i) => (filter === "pending" ? (i.status === "pending" || i.status === "partially_approved") : i.status === filter)));
        const chip = (value, label) =>
          `<button type="button" class="ikg-ot-chip${filter === value ? " active" : ""}" data-ot-filter="${escapeAttr(value)}">${escapeAttr(label)}</button>`;
        const chips = `
          <div class="ikg-ot-chips">
            ${chip("all", `All (${all.length})`)}
            ${groups.pending.length ? chip("pending", `Awaiting (${groups.pending.length})`) : ""}
            ${groups.approved.length ? chip("approved", `Approved (${groups.approved.length})`) : ""}
            ${groups.rejected.length ? chip("rejected", `Rejected (${groups.rejected.length})`) : ""}
          </div>`;
        return [
          chips,
          otSectionHtml("Awaiting approval", keep(groups.pending)),
          otSectionHtml("Ongoing", keep(groups.ongoing)),
          otApprovedSectionsHtml(keep(groups.approved)),
          otSectionHtml("Rejected", keep(groups.rejected)),
        ].join("");
      };

      function renderOvertimeTab() {
        const pane = document.getElementById("ikg-ot-pane");
        if (!pane) return;
        const todayStr = toYMD(new Date());
        const otStore = readDeelStore(DEEL_OVERTIME_LIST_KEY);
        const syncButton = `<button type="button" class="ikg-ot-sync" data-ot-sync="1" title="Sync Deel now">↻</button>`;

        if (!otStore) {
          pane.innerHTML = `
            <div class="ikg-pto-onboard">
              <div class="ikg-pto-onboard-title">👺 Sync to load your Overtime</div>
              <div>Overtime submissions and approvals come from Deel. Log in to Deel in this browser if the sync asks for it.</div>
              <button type="button" class="ikg-pto-cta" style="background:var(--ot);" data-ot-sync="1">Sync now</button>
            </div>`;
          return;
        }

        const groups = IkgWorkRules.groupOvertimeRequests(otStore?.requests, todayStr);
        otItemsById.clear();
        [...groups.ongoing, ...groups.pending, ...groups.approved, ...groups.rejected].forEach((i) => otItemsById.set(i.id, i));

        const syncedAt = otStore?.syncedAt;
        const isStale = Date.now() - syncedAt > STALE_SYNC_MS;

        pane.innerHTML = `
          <div class="ikg-ot-col ikg-ot-col--summary">
            <div class="ikg-ot-head"><span>Summary</span><span class="ikg-ot-synced${isStale ? " is-stale" : ""}">${Number.isFinite(syncedAt) ? formatSyncedAgo(syncedAt) : ""}</span>${syncButton}</div>
            <section class="ikg-ot-hero">
              <div class="ikg-ot-hero-top"><span class="ikg-ot-hero-name">👺 Approved Overtime</span></div>
              <div class="ikg-ot-hero-num">+${IkgWorkRules.formatAmount(groups.totalApprovedHrs)}<small> hrs</small></div>
              <div class="ikg-ot-sub">${groups.countApproved} approved shift${groups.countApproved === 1 ? "" : "s"}${groups.countPending > 0 ? ` · ${groups.countPending} pending (+${IkgWorkRules.formatAmount(groups.totalPendingHrs)}h)` : ""}</div>
            </section>
          </div>
          <div class="ikg-ot-col ikg-ot-col--list">
            <div class="ikg-ot-head"><span>Requests</span></div>
            ${otListHtml(groups)}
          </div>`;
      }

      const bindOvertimePaneEvents = ({ onJump, onBack }) => {
        const pane = document.getElementById("ikg-ot-pane");
        pane?.addEventListener("click", (e) => {
          const target = e.target.closest("[data-ot-focus], [data-ot-filter], [data-ot-more], [data-ot-sync]");
          if (!target) return;
          if (target.dataset.otFocus) {
            const item = otItemsById.get(target.dataset.otFocus);
            if (item) onJump(item);
          } else if (target.dataset.otFilter) {
            otStatusFilter = target.dataset.otFilter;
            renderOvertimeTab();
          } else if (target.dataset.otMore) {
            otExpandedYears.add(Number(target.dataset.otMore));
            renderOvertimeTab();
          } else {
            document.getElementById("ikg-btn-fetch")?.click();
          }
        });
        document.getElementById("ikg-cal-focus-chip")?.addEventListener("click", (e) => {
          if (e.target.closest("[data-ot-back]")) onBack();
        });
      };

      let lastCalendarMonth = { monthStr: "", rows: [] };

      const LEDGER_REASON_LABELS = Object.freeze({
        "full-pto": "Full-day leave (no effect)", weekend: "Weekend", holiday: "Public holiday", today: "Today (still in progress)",
        "yesterday-lag": "Yesterday (checkout sync lags until 18:00)", ignored: "Ignored by you", "wfh-excluded": "WFH, not counted (Settings)",
        event: "Event day (attendance only)", future: "Future", "no-punches": "No punches and no leave",
      });

      const ledgerChartSvg = (lines, rowsByDate, daysInMonth) => {
        const points = lines.filter((l) => l.included);
        if (!points.length) return "";
        const W = 760, H = 180, padL = 58, padR = 12, padT = 12, padB = 24;
        const axisLabel = (v) => {
          const mins = Math.round(Math.abs(v) * 60);
          const text = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60 ? `${String(mins % 60).padStart(2, "0")}m` : ""}` : `${mins}m`;
          return v > 0 ? `+${text}` : v < 0 ? `−${text}` : "0";
        };
        const values = [0, ...points.map((p) => p.runningNetHrs)];
        const maxAbs = Math.max(1, ...values.map(Math.abs));
        const x = (dateStr) => padL + ((Number(dateStr.slice(8)) - 1) / Math.max(1, daysInMonth - 1)) * (W - padL - padR);
        const y = (v) => padT + ((maxAbs - v) / (2 * maxAbs)) * (H - padT - padB);
        const zeroY = y(0);
        const path = points.map((p, i) => `${i ? "L" : "M"}${x(p.dateStr).toFixed(1)},${y(p.runningNetHrs).toFixed(1)}`).join(" ");
        const gradients = [];
        const dots = points.map((p, i) => {
          const d = rowsByDate.get(p.dateStr);
          const v = calendarVisual(d);
          let fill = v.fill;
          if (v.ptoShare) {
            const cut = (1 - v.ptoShare).toFixed(2);
            gradients.push(`<linearGradient id="nl-pto-${i}" x1="0" y1="0" x2="1" y2="1"><stop offset="${cut}" style="stop-color:${v.fill}"/><stop offset="${cut}" style="stop-color:var(--pto)"/></linearGradient>`);
            fill = `url(#nl-pto-${i})`;
          }
          const ring = d.events?.length || (d.isWFH && !d.isWfhExcluded) ? "var(--primary)" : v.pending ? "var(--pto)" : "transparent";
          const tip = [`${p.dateStr} · ${formatDurFromDec(p.effectiveHrs, false)} − ${formatDurFromDec(p.baselineHrs, false)} = ${formatDurFromDec(p.flexHrs, true)} · running ${formatDurFromDec(p.runningNetHrs, true)}`, v.marks].filter(Boolean).join(" ");
          return `<circle data-tape-date="${p.dateStr}" cx="${x(p.dateStr).toFixed(1)}" cy="${y(p.runningNetHrs).toFixed(1)}" r="5.5" style="fill:${fill}; stroke:${ring}; cursor:pointer;" stroke-width="2.5"${v.pending ? ' stroke-dasharray="2 2"' : ""}><title>${escapeAttr(tip)}</title></circle>`;
        }).join("");
        const ticks = [maxAbs, maxAbs / 2, 0, -maxAbs / 2, -maxAbs].map((v) =>
          `<text x="${padL - 6}" y="${y(v) + 3}" text-anchor="end" font-size="10" fill="var(--text-muted)">${axisLabel(v)}</text>`).join("");
        const dayTicks = [1, 8, 15, 22, daysInMonth].map((dNum) => {
          const tx = padL + ((dNum - 1) / Math.max(1, daysInMonth - 1)) * (W - padL - padR);
          return `<text x="${tx}" y="${H - 6}" text-anchor="middle" font-size="10" fill="var(--text-muted)">${dNum}</text>`;
        }).join("");
        return `<svg class="nl-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running net balance by day">
          <defs>
            ${gradients.join("")}
            <clipPath id="nl-above"><rect x="0" y="0" width="${W}" height="${zeroY}"/></clipPath>
            <clipPath id="nl-below"><rect x="0" y="${zeroY}" width="${W}" height="${H - zeroY}"/></clipPath>
          </defs>
          ${ticks}${dayTicks}
          <line x1="${padL}" x2="${W - padR}" y1="${zeroY}" y2="${zeroY}" stroke="var(--border)" stroke-dasharray="4 3"/>
          <path d="${path}" fill="none" style="stroke:${TONE_COLORS.surplus}" stroke-width="2" clip-path="url(#nl-above)"/>
          <path d="${path}" fill="none" style="stroke:${TONE_COLORS.deficit}" stroke-width="2" clip-path="url(#nl-below)"/>
          ${dots}
        </svg>`;
      };

      const ledgerRowHtml = (line, d) => {
        const fmt = (h) => formatDurFromDec(h, false);
        const parts = [
          line.officeHrs ? `🏢 ${fmt(line.officeHrs)}` : "",
          line.wfhHrs ? `🏠 ${fmt(line.wfhHrs)}` : "",
          line.ptoCreditHrs ? `🏝️ ${fmt(line.ptoCreditHrs)}` : "",
          line.eventCreditHrs ? `🎉 ${fmt(line.eventCreditHrs)}` : "",
        ].filter(Boolean);
        const worked = parts.length ? parts.join(" + ") : "0m";
        const needsSteps = d.isPartialPTO || d.events?.length || d.schedule?.mode === "event-full";
        const steps = needsSteps ? IkgWorkRules.explainDayTarget({ ...d, isEventDay: d.isEventDay }).steps : [];
        const flexColor = toneColor(d.toneGrade);
        return `<div class="nl-row" data-date="${line.dateStr}">
            <span>${formatYmd(line.dateStr)} ${new Date(`${line.dateStr}T00:00:00`).toLocaleDateString("en-US", { weekday: "short" })}${d.isSpoofed ? " ✏️" : ""}</span>
            <span>${worked} − ${fmt(line.baselineHrs)}</span>
            <span class="nl-flex" style="color:${flexColor}">= ${formatDurFromDec(line.flexHrs, true)}</span>
            <span class="nl-run">${formatDurFromDec(line.runningNetHrs, true)}</span>
            ${steps.length ? `<div class="nl-steps">${steps.map(escapeAttr).join("\n")}</div>` : ""}
          </div>`;
      };

      const ledgerCsv = (lines) =>
        [["date", "reason", "office_h", "wfh_h", "pto_credit_h", "event_credit_h", "effective_h", "target_h", "flex_h", "running_net_h"].join(","),
          ...lines.map((l) => [l.dateStr, l.reason, l.officeHrs, l.wfhHrs, l.ptoCreditHrs, l.eventCreditHrs, l.effectiveHrs, l.baselineHrs, l.flexHrs, l.included ? l.runningNetHrs : ""].join(","))].join("\n");

      const renderNetLedger = () => {
        const body = document.getElementById("nl-body");
        const title = document.getElementById("nl-title");
        if (!body) return;
        const { monthStr, rows } = lastCalendarMonth;
        const [y, m] = monthStr.split("-").map(Number);
        title.textContent = `🧾 How ${new Date(y, m - 1, 1).toLocaleString("default", { month: "long", year: "numeric" })} Net Balance is calculated`;
        const { lines, totals } = IkgWorkRules.explainMonth(rows);
        const rowsByDate = new Map(rows.map((r) => [r.dateStr, r]));
        const counted = lines.filter((l) => l.included);
        const fmt = (h) => formatDurFromDec(h, false);
        const excludedLines = lines.filter((l) => !l.included);
        const excludedHtml = Object.keys(LEDGER_REASON_LABELS)
          .map((reason) => {
            const dates = excludedLines.filter((l) => l.reason === reason).map((l) => formatYmd(l.dateStr));
            return dates.length ? `<div><b>${LEDGER_REASON_LABELS[reason]}</b> (${dates.length}): ${dates.join(", ")}</div>` : "";
          })
          .join("");

        body.innerHTML = `
          <div class="nl-formula">Net = Σ Effective − Σ Target = ${fmt(totals.actualHrs)} − ${fmt(totals.targetHrs)} = <span class="${totals.netHrs >= 0 ? "pos" : "neg"}">${formatDurFromDec(totals.netHrs, true)}</span></div>
          <div class="nl-split">Σ Effective = 🏢 office ${fmt(totals.officeHrs)} + 🏠 WFH ${fmt(totals.wfhHrs)} + 🏝️ PTO credit ${fmt(totals.ptoCreditHrs)} + 🎉 event credit ${fmt(totals.eventCreditHrs)}</div>
          ${counted.length ? `${ledgerChartSvg(lines, rowsByDate, new Date(y, m, 0).getDate())}<div class="hm-legend nl-legend">${LEDGER_LEGEND_HTML}</div>` : `<div class="nl-empty">Nothing counted yet this month.</div>`}
          <div class="nl-tape">
            <div class="nl-row nl-head"><span>Day</span><span>worked + credit − target</span><span>± flex</span><span class="nl-run">running</span></div>
            ${counted.map((l) => ledgerRowHtml(l, rowsByDate.get(l.dateStr))).join("")}
            <div class="nl-row nl-total"><span></span><span>Net Balance</span><span></span><span class="nl-run ${totals.netHrs >= 0 ? "pos" : "neg"}">${formatDurFromDec(totals.netHrs, true)}</span></div>
          </div>
          ${excludedLines.length ? `<details class="nl-excluded"><summary>Not counted (${excludedLines.length} days)</summary>${excludedHtml}</details>` : ""}
          <div class="nl-actions"><button type="button" class="ikg-btn-outline" id="nl-copy-csv" style="margin:0;">Copy as CSV</button></div>`;
        body.dataset.csv = ledgerCsv(lines);
      };

      const renderDayModalNotes = (dateStr) => {
        const el = document.getElementById("dm-day-notes");
        if (!el) return;
        const evalDay = evaluateDay(IKG_DataStore.getDayContext(dateStr, IKG_DataStore.buildSnapshot()));
        const note = (icon, title, body, tone = "", actionHtml = "") =>
          `<div class="dm-note${tone ? ` dm-note--${tone}` : ""}"><span>${icon}</span><div><b>${escapeAttr(title)}</b>${body ? `<div>${escapeAttr(body)}</div>` : ""}${actionHtml}</div></div>`;
        const otStore = readDeelStore(DEEL_OVERTIME_LIST_KEY);
        const otItem = (otStore?.requests || []).find((r) => r.date === dateStr);
        const notes = [
          otItem ? note("👺", `Overtime · +${IkgWorkRules.formatAmount(otItem.hours)}h (${otItem.status.toUpperCase()})`, [otItem.stageSummary, otItem.description].filter(Boolean).join(" · "), "ot") : "",
          evalDay.shortfall ? note("⚠️", evalDay.shortfall.badge ? `${evalDay.shortfall.badge} · ${evalDay.shortfall.detail}` : evalDay.shortfall.detail, "", "bad", shortfallActionHtml(evalDay.shortfall)) : "",
          evalDay.uncountedHrs > 0 && evalDay.plannedWindow
            ? note("⏸️", `${formatDurFromDec(evalDay.uncountedHrs, false)} of meal break isn't counted`, `Your leave sets work to ${IkgWorkRules.formatWindow(evalDay.plannedWindow)}; punches during the meal break next to it don't add hours or flex.`)
            : "",
          evalDay.leaveWorkedHrs > 0
            ? note(LEAVE_WORKED_ICON, `${IkgWorkRules.formatAmount(evalDay.leaveWorkedHrs)}h worked inside your leave still counts`, `You punched during your leave ${evalDay.ptoWindowLabel}. It adds to hours and flex on top of the leave credit. HR counts it today; that may change, so check before relying on it.`, "warn")
            : "",
          ...punctualityList(evalDay)
            .filter((f) => !(evalDay.shortfall && PUNCTUALITY_CODES.has(evalDay.shortfall.code) && evalDay.shortfall.badge === f.badge))
            .map((f) => note("⏰", `${f.badge} · ${f.detail}`, "", "bad")),
          evalDay.events.length
            ? note(
                "🎉",
                evalDay.eventLabel,
                [
                  ...evalDay.events.map((e) => [e.time, e.allDay ? "All day" : e.clockOutAfter ? `Clock out from ${e.clockOutAfter}` : ""].filter(Boolean).join(" · ")),
                  evalDay.isEventDay ? "Attendance only (uncounted in net flex)" : ""
                ].filter(Boolean).join(" · "),
                "event"
              )
            : "",
          evalDay.isFullPTO || evalDay.isPartialPTO ? note(IkgWorkRules.ptoIconsOf(evalDay.ptoType), `${evalDay.ptoType}${evalDay.isPartialPTO ? ` · ${evalDay.ptoHrs}h` : ""}`, [evalDay.ptoWindowLabel, evalDay.ptoDescription].filter(Boolean).join(" · "), "pto") : "",
          evalDay.pendingPTO ? note("⏳", `${evalDay.pendingPTO.type} · ${evalDay.pendingPTO.hours}h awaiting approval`, "Not counted until approved", "pto") : "",
          evalDay.isWfhExcluded ? note("🏠", "WFH · not counted", "Settings → Calculate WFH hours is off") : "",
          evalDay.isPartialPTO && !evalDay.isFullPTO && !evalDay.events.length
            ? note("🎯", "How this day's target is set", IkgWorkRules.explainDayTarget(evalDay).steps.join(" · "))
            : "",
        ].filter(Boolean);
        el.innerHTML = notes.join("");
        el.style.display = notes.length ? "flex" : "none";
      };

      function renderSpecialDaysCard() {
        const card = document.getElementById("ikg-special-days-card");
        if (!card) return;
        const store = readSpecialDays();
        const todayStr = toYMD(new Date());
        const sorted = [...store.events].sort((a, b) => a.date.localeCompare(b.date));
        const upcoming = sorted.filter((e) => e.date >= todayStr);
        const recent = sorted.filter((e) => e.date < todayStr).slice(-3);
        const rule = (e) => (e.allDay ? "whole day" : eventRuleText(e));
        const row = (e, isPast) => `
          <div class="ikg-sd-row${isPast ? " is-past" : ""}">
            <span>${formatYmd(e.date, true)}</span>
            <span>🎉 ${escapeAttr(e.name)}${e.time ? ` <span style="color:var(--text-muted)">· ${escapeAttr(e.time)}</span>` : ""}</span>
            <span class="ikg-sd-rule">${escapeAttr(rule(e))}</span>
          </div>`;
        const status = !SPECIAL_DAYS_URL
          ? "Not configured"
          : store.fetchedAt ? formatSyncedAgo(store.fetchedAt) : "Not synced yet";
        const rejected = store.rejected?.length
          ? `<div style="margin-top:8px; font-size:11px; color:var(--warn);">⚠️ ${store.rejected.length} entr${store.rejected.length > 1 ? "ies" : "y"} skipped: ${store.rejected.map((r) => `#${r.index + 1} ${escapeAttr(r.reason)}`).join(" · ")}</div>`
          : "";
        card.innerHTML = `
          <div class="ikg-card-title" style="display:flex; justify-content:space-between; margin-bottom:6px;"><span>🎉 Special days</span><span style="text-transform:none; letter-spacing:0; font-weight:500;">${status}</span></div>
          <div style="font-size:12px; color:var(--text-muted); line-height:1.5;">Company events shared by the team. "Clock out from 17:30": you may leave for the event, only your clock-in is checked. "Clock in from 11:00": only your clock-out is checked. Those days are attendance-only and not counted in Net Balance. An all-day event counts the whole shift as work.</div>
          <div class="ikg-sd-list">${[...recent.map((e) => row(e, true)), ...upcoming.map((e) => row(e, false))].join("") || `<div class="ikg-pto-empty">No special days announced.</div>`}</div>
          ${rejected}`;
      }

      const renderUpcomingSummary = (plannedDays, plannedHours) => {
        const set = (id, html) => {
          const el = document.getElementById(id);
          if (el) el.innerHTML = html;
        };
        const muted = (text) => `<span style="color:var(--text-muted)">${text}</span>`;
        set("side-val-days", plannedDays ? `🏝️ ${plannedDays} PTO day${plannedDays > 1 ? "s" : ""}` : muted("Nothing planned"));
        set("side-val-actual", plannedHours ? `${formatDurFromDec(plannedHours, false)} ${muted("PTO planned")}` : muted("--"));
        set("side-val-target", muted("--"));
        set("side-val-net", muted("--"));
        set("ikg-flex-insight", "");
      };

      function sanitizeOverrides() {
        try {
          const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
          const localCache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
          let changed = false;

          const toTimeInputStr = (ms) => {
            if (!ms) return "";
            const d = new Date(ms);
            const pad = (n) => String(n).padStart(2, "0");
            return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          };

          for (const [dateStr, ov] of Object.entries(overrides)) {
            if (!ov) continue;
            const rec = localCache[dateStr];
            const nativeIn = rec?.startTime ? toTimeInputStr(rec.startTime) : "";
            const nativeOut = rec?.endTime ? toTimeInputStr(rec.endTime) : "";

            const manInMatches = !ov.manualIn || ov.manualIn === nativeIn;
            const manOutMatches = !ov.manualOut || ov.manualOut === nativeOut;

            if (manInMatches && manOutMatches && !ov.isIgnored) {
              delete overrides[dateStr];
              changed = true;
            } else {
              if (manInMatches && ov.manualIn) {
                ov.manualIn = null;
                changed = true;
              }
              if (manOutMatches && ov.manualOut) {
                ov.manualOut = null;
                changed = true;
              }
            }
          }

          if (changed) {
            localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));
          }
        } catch (e) {
          IkgLog.error("Error sanitizing overrides", e);
        }
      }

      // --- RENDER CALENDAR ENGINE (WITH 3-DAY GRACE PERIOD & PTO WARNINGS) ---
      async function renderCalendar() {
        sanitizeOverrides();
        if (!holidayFailedYears.has(currentViewYear)) {
          try {
            await ensureHolidaysSecured(currentViewYear);
          } catch (e) {
            holidayFailedYears.add(currentViewYear);
            IkgLog.warn(`Holidays for ${currentViewYear} unavailable; calendar renders without them`, e?.status ?? e);
            updateHeaderStatus(`${currentViewYear} holidays unavailable`, "var(--text-muted)");
          }
        }

        const grid = document.getElementById('ikg-cal-grid');
        const headerText = document.getElementById("ikg-cal-month-text");
        const prevBtn = document.getElementById("ikg-prev-month");
        const nextBtn = document.getElementById("ikg-next-month");

        if (!grid) return;

        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        headerText.innerText = `${monthNames[currentViewMonth - 1]} ${currentViewYear}`;

        const todayReal = new Date();
        nextBtn.classList.remove("hidden");
        document.getElementById("ikg-cal-today")?.classList.toggle("hidden", currentViewYear === todayReal.getFullYear() && currentViewMonth === todayReal.getMonth() + 1);
        if (globalFirstDate !== "--") {
          const fd = new Date(globalFirstDate);
          prevBtn.classList.toggle("hidden", currentViewYear === fd.getFullYear() && currentViewMonth === fd.getMonth() + 1);
        }

        const firstDay = new Date(currentViewYear, currentViewMonth - 1, 1).getDay();
        const daysInMonth = new Date(currentViewYear, currentViewMonth, 0).getDate();

        const monthStr = `${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`;
        const todayStr = `${todayReal.getFullYear()}-${String(todayReal.getMonth() + 1).padStart(2, "0")}-${String(todayReal.getDate()).padStart(2, "0")}`;

        const snapshot = IKG_DataStore.buildSnapshot();

        let monthWorkedDays = 0, monthTotalHours = 0, monthTargetHours = 0, monthFullPTODays = 0, monthPartialPTODays = 0;
        let monthWFHDays = 0, monthOfficeDays = 0;
        let plannedPtoDays = 0, plannedPtoHours = 0;
        let wfhOffDays = 0, wfhOffHours = 0;
        const missingDays = [];
        const reasonsByDate = {};
        const monthRows = [];

        // 🎯 DYNAMIC MONTH EVALUATION RULES (Grace Period Checks)
        const currentRealMonthStr = `${todayReal.getFullYear()}-${String(todayReal.getMonth() + 1).padStart(2, "0")}`;
        const prevMonthD = new Date(todayReal.getFullYear(), todayReal.getMonth() - 1, 1);
        const prevMonthStr = `${prevMonthD.getFullYear()}-${String(prevMonthD.getMonth() + 1).padStart(2, "0")}`;

        // Calculate working days elapsed in the current real month
        let workingDaysElapsedInCurrentMonth = 0;
        let checkIter = new Date(todayReal.getFullYear(), todayReal.getMonth(), 1);
        const currentHolidays = JSON.parse(localStorage.getItem(`IKG_HOLIDAYS_${todayReal.getFullYear()}`) || "{}");

        while (checkIter <= todayReal) {
          const dStr = toYMD(checkIter);
          const dayOfWeek = checkIter.getDay();
          if (dayOfWeek !== 0 && dayOfWeek !== 6 && !currentHolidays[dStr]) {
            workingDaysElapsedInCurrentMonth++;
          }
          checkIter.setDate(checkIter.getDate() + 1);
        }

        // Determine if the currently viewed month should be evaluated for warnings
        let isTargetForWarning = false;
        if (monthStr === currentRealMonthStr) {
          isTargetForWarning = true; // Current month always evaluates
        } else if (monthStr === prevMonthStr && workingDaysElapsedInCurrentMonth <= 3) {
          isTargetForWarning = true; // Previous month evaluates ONLY if <= 3 working days into current month
        }

        const otStore = readDeelStore(DEEL_OVERTIME_LIST_KEY);
        const otByDate = new Map((otStore?.requests || []).map((r) => [r.date, r]));

        let htmlBuffer = "";
        for (let i = 0; i < firstDay; i++) htmlBuffer += `<div class="ikg-day empty"></div>`;

        for (let i = 1; i <= daysInMonth; i++) {
          const dateStr = `${monthStr}-${String(i).padStart(2, "0")}`;
          const record = snapshot.cache[dateStr];
          const evalDay = evaluateDay(IKG_DataStore.getDayContext(dateStr, snapshot));

          let isToday = dateStr === todayStr;
          let cellContent = "";
          let partialPill = "";

          // 🎯 MISSING-DAY EVALUATION
          if (isTargetForWarning && evalDay.shortfall && MISSING_PUNCH_CODES.has(evalDay.shortfall.code)) {
            missingDays.push(dateStr);
            reasonsByDate[dateStr] = evalDay.shortfall;
          }
          if (evalDay.isWfhExcluded && !isToday) {
            wfhOffDays++;
            wfhOffHours = safeFloat(wfhOffHours + evalDay.rawActualHrs);
          }

          const countedReason = IkgWorkRules.countedReason({ ...evalDay, isToday });
          monthRows.push({ ...evalDay, countedReason, isCounted: IkgWorkRules.isCountedReason(countedReason) });

          if (evalDay.isFuture && (evalDay.isFullPTO || evalDay.isPartialPTO)) {
            plannedPtoDays++;
            plannedPtoHours = safeFloat(plannedPtoHours + (evalDay.isFullPTO ? IkgWorkRules.FULL_PTO_HRS : evalDay.ptoHrs));
          }

          const ptoPillTip = evalDay.ptoDescription
            ? { cls: " ikg-fast-tt no-dot", attr: ` data-title="${ptoTooltip(evalDay, evalDay.ptoType)}"` }
            : { cls: "", attr: "" };

          if (isFetchingData && dateStr <= todayStr && record === undefined && !evalDay.isFullPTO) {
              cellContent = `<div class="ikg-cell-data"><div class="skeleton skel-hrs"></div><div class="skeleton skel-box"></div></div>`;
          } else if (evalDay.status === 'holiday') {
              cellContent = `<div class="pto-pill" style="background:rgba(59,130,246,0.1); color:var(--primary); border-color:var(--primary);">🎊 ${evalDay.holidayName}</div>`;
          } else if (evalDay.status === 'weekend-empty') {
              cellContent = ``;
          } else if (evalDay.status === 'omitted') {
              if (evalDay.ptoType) {
                  cellContent = `<div class="pto-pill${ptoPillTip.cls}"${ptoPillTip.attr} style="background:rgba(245, 158, 11, 0.1); color:var(--warn); border-color:var(--warn);">🌴 ${evalDay.ptoType}</div>`;
              } else {
                  cellContent = `<div style="margin:auto; color:var(--text-muted); font-size:11px; font-weight:600; text-align:center; opacity: 0.5;">No Punches</div>`;
              }
          } else if (evalDay.isFullPTO) {
              cellContent = `<div class="pto-pill${ptoPillTip.cls}"${ptoPillTip.attr}>${escapeAttr(fullPtoLabel(evalDay.ptoType))}</div>`;
          } else if (evalDay.schedule.mode === "event-full" && hasNoPunchesYet(evalDay)) {
              cellContent = `<div class="pto-pill ikg-event-cell ikg-fast-tt no-dot" data-title="${escapeAttr(eventTooltip(evalDay))}">🎉 ${escapeAttr(evalDay.eventLabel)}</div>`;
          } else if (evalDay.plannedWindow && (evalDay.isFuture || (isToday && hasNoPunchesYet(evalDay)))) {
              partialPill += partialPtoPillHtml(evalDay);
              cellContent = plannedCellHtml(evalDay);
          } else if (evalDay.effStart || evalDay.effEnd || evalDay.isSpoofed || evalDay.actualHrs > 0) {
            let pendingIcon = "";
            let timesClass = "";

            const inTimeDisplay = evalDay.effStart ? formatTime(evalDay.effStart) : (record?.startTime ? formatTime(record.startTime) : "--:--");
            let outTimeDisplay = evalDay.effEnd ? formatTime(evalDay.effEnd) : (record?.endTime ? formatTime(record.endTime) : "--:--");

            if (evalDay.status === "pending") {
                timesClass = "pending";
                pendingIcon = ' <span style="font-size:12px; margin-bottom:2px;" title="Waiting for checkout data...">⌛</span>';
                outTimeDisplay = "Pending";
            }

            if (evalDay.isWfhExcluded) {
                partialPill += headerPillHtml("wfh-off", "🏠 WFH · not counted", WFH_EXCLUDED_TIP);
            } else if (evalDay.isWFH) {
                partialPill += headerPillHtml("wfh", "🏠 WFH", "Work From Home");
            }
            partialPill += correctionPillHtml(evalDay);

            partialPill += partialPtoPillHtml(evalDay);

            // 🎯 BADGE SEPARATION & UNIFORM CELL WIDTH ALIGNMENT
            const overrideBadge = (evalDay.isSpoofed && !evalDay.isIgnored)
              ? `<span class="ikg-fast-tt no-dot" data-title="Manual Override Active (Custom Times)" style="font-size:9px; background:rgba(245,158,11,0.2); border:1px solid rgba(245,158,11,0.4); color:var(--warn); padding:1px 4px; border-radius:4px; font-weight:800; white-space:nowrap; flex-shrink:0; cursor:help;">✏️ OVR</span>`
              : '';

            const ignoredBadge = evalDay.isIgnored
              ? `<span class="ikg-fast-tt no-dot" data-title="Omitted from System Totals" style="font-size:9px; background:rgba(239,68,68,0.2); border:1px solid rgba(239,68,68,0.4); color:var(--danger); padding:1px 4px; border-radius:4px; font-weight:800; white-space:nowrap; flex-shrink:0; cursor:help;">⚠️ IGNORED</span>`
              : '';

            let graceBadge = "";
            if (evalDay.status === "yesterday-grace") {
                graceBadge = `<span class="ikg-fast-tt no-dot" data-title="System checkout syncs lag by 1 day. Hour thresholds remain unpenalized until 6:00 PM today." style="font-size:9px; background:rgba(148,163,184,0.15); border:1px solid rgba(148,163,184,0.3); color:var(--text-muted); padding:1px 4px; border-radius:4px; font-weight:700; white-space:nowrap; flex-shrink:0; cursor:help;">⏳ LAG</span>`;
            }

            const flexTooltip = evalDay.isWfhExcluded
              ? "Not counted (WFH excluded in Settings)"
              : evalDay.shortfall ? shortfallTip(evalDay.shortfall)
              : evalDay.flexHrs >= 0 ? `+${formatDurFromDec(evalDay.flexHrs, false)}` : `Short by ${formatDurFromDec(Math.abs(evalDay.flexHrs), false)}`;
            const shownHrs = evalDay.isWfhExcluded ? evalDay.rawActualHrs : evalDay.actualHrs;
            let activeShiftStyles = isToday && evalDay.status !== "pass" && evalDay.status !== "partial-pto-pass" ? "background:var(--primary-glow); border:1px solid var(--border);" : "";

            cellContent = `
                <div class="ikg-cell-data">
                    <div class="ikg-total-hrs" style="color:${toneColor(evalDay.toneGrade)}; width:100%; margin-bottom:4px; min-height:22px; display:flex; align-items:center; justify-content:space-between; gap:4px;">
                        <span class="ikg-fast-tt no-dot" data-title="${flexTooltip}">${shownHrs > 0 ? shownHrs.toFixed(2) + "h" : isToday ? "--.--h" : "0.00h"}</span>
                        <div style="display:flex; align-items:center; gap:3px; flex-wrap:nowrap; overflow:hidden; margin-left:auto;">
                            ${pendingIcon} ${graceBadge} ${overrideBadge} ${ignoredBadge} ${shortfallBadgeHtml(evalDay)} ${leaveWorkedBadgeHtml(evalDay)}
                        </div>
                    </div>
                    <div class="ikg-times ${timesClass}" style="margin-top:auto; ${activeShiftStyles}">
                        <div><span class="ikg-time-label">IN</span> ${punchTimeHtml("in", inTimeDisplay, evalDay.punchSources.in)}</div>
                        <div><span class="ikg-time-label">OUT</span> ${punchTimeHtml("out", outTimeDisplay, evalDay.punchSources.out)}</div>
                    </div>
                </div>`;
        } else if (evalDay.shortfall) {
            cellContent = shortfallCellHtml(evalDay);
        }

          const otItem = otByDate.get(dateStr);
          if (otItem) partialPill += overtimePillHtml(otItem);
          partialPill += pendingPtoPillHtml(evalDay);
          partialPill = eventPillHtml(evalDay) + partialPill;

        // 🎯 Check if this date was updated during the latest sync cycle
      const isRecentlyUpdated = window.ikgUpdatedDates && window.ikgUpdatedDates.has(dateStr);
      const glowClass = isRecentlyUpdated ? "wfh-updated" : "";

          htmlBuffer += `
          <div class="ikg-day ${isToday ? "today" : ""} ${glowClass}" data-date="${dateStr}">
              <div class="ikg-date-header">
                  ${partialPill ? `<div class="ikg-pill-row">${partialPill}</div>` : ""}
                  ${isToday ? `<span class="ikg-today-badge">TODAY</span>` : ""}
                  <div class="ikg-date-num">${i}</div>
              </div>
              ${cellContent}
          </div>`;
        }

        const month = IkgWorkRules.summarizeMonth(monthRows);
        lastCalendarMonth = { monthStr, rows: monthRows };
        monthWorkedDays = month.workedDays;
        monthFullPTODays = month.fullPtoDays;
        monthPartialPTODays = month.partialPtoDays;
        monthOfficeDays = month.officeDays;
        monthWFHDays = month.wfhDays;
        monthTotalHours = month.actualHrs;
        monthTargetHours = month.targetHrs;

        const totalCells = firstDay + daysInMonth;
        for (let i = 0; i < 42 - totalCells; i++) htmlBuffer += `<div class="ikg-day empty"></div>`;

        const isFutureMonth = monthStr > currentRealMonthStr;
        const focus = activePtoFocus(monthStr);
        const otFoc = activeOtFocus(monthStr);

        requestAnimationFrame(() => {
          grid.innerHTML = htmlBuffer;
          applyPtoFocus(grid, focus, otFoc);
          renderFocusChip(focus, otFoc);

          const netBalance = month.netHrs;
          let subDays = [];
          if (monthOfficeDays > 0) subDays.push(`🏢 ${monthOfficeDays}`);
          if (monthWFHDays > 0) subDays.push(`🏠 ${monthWFHDays}`);
          let ptoTxt = [];
          if (monthFullPTODays > 0) ptoTxt.push(`${monthFullPTODays} Full`);
          if (monthPartialPTODays > 0) ptoTxt.push(`${monthPartialPTODays} Part`);
          if (ptoTxt.length > 0) subDays.push(`🏝️ ${ptoTxt.join(', ')}`);

          let daysHtml = `<div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;"><div style="white-space:nowrap;">${monthWorkedDays}</div>`;
          if (subDays.length > 0) {
              daysHtml += `<div style="font-size:10px; color:var(--text-muted); font-weight:500; text-align:right;">${subDays.join(' | ')}</div>`;
          }
          daysHtml += `</div>`;

          const sideDaysEl = document.getElementById("side-val-days");
          if (sideDaysEl) {
            sideDaysEl.innerHTML = daysHtml;
            if (sideDaysEl.parentElement) {
                sideDaysEl.parentElement.style.alignItems = "flex-start";
                sideDaysEl.parentElement.style.gap = "12px";
            }
          }

          const sideActualEl = document.getElementById("side-val-actual");
          if (sideActualEl) {
            sideActualEl.innerHTML = `
                <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
                    <div style="white-space:nowrap;">${formatDurFromDec(monthTotalHours, false)}</div>
                    <div style="font-size:10px; color:var(--text-muted); font-weight:500; text-align:right;">${actualBreakdownText(month)}</div>
                </div>`;
            if (sideActualEl.parentElement) {
                sideActualEl.parentElement.style.alignItems = "flex-start";
                sideActualEl.parentElement.style.gap = "12px";
            }
          }

          const targetEl = document.getElementById("side-val-target");
          if (targetEl) targetEl.innerText = formatDurFromDec(monthTargetHours, false);

          const balanceEl = document.getElementById("side-val-net");
          if (balanceEl) {
            let insightEl = document.getElementById("ikg-flex-insight");
            if (!insightEl) { insightEl = document.createElement("div"); insightEl.id = "ikg-flex-insight"; balanceEl.parentNode.insertAdjacentElement("afterend", insightEl); }

            if (netBalance > 0) {
              balanceEl.innerHTML = `<span class="good">${formatDurFromDec(netBalance, true)}</span>`;
              const burnDays = Math.ceil(netBalance / 0.5);
              insightEl.innerHTML = `<div style="font-size:10.5px; color:var(--text-muted); margin-top:8px; display:flex; gap:6px; align-items:center; line-height:1.2;"><span>💡</span><span>Flex burns <b>31m/day</b> · ~<b>${burnDays} late-ins</b> to clear</span></div>`;
            } else if (netBalance < 0) {
              balanceEl.innerHTML = `<span class="bad">${formatDurFromDec(netBalance, true)}</span>`;
              insightEl.innerHTML = "";
            } else {
              balanceEl.innerHTML = `<span style="color:var(--text-muted)">Perfect</span>`;
              insightEl.innerHTML = "";
            }
          }

          const cardTitleEl = document.getElementById("side-card-title");
          if (cardTitleEl) cardTitleEl.innerText = isFutureMonth ? "Upcoming" : "This Month";
          if (isFutureMonth) renderUpcomingSummary(plannedPtoDays, plannedPtoHours);

          // 🎯 RENDER INTERACTIVE WARNING CARD WITH UN-IGNORE TRAY
          renderMissingDaysWarning(missingDays, reasonsByDate);
          renderWfhOffLine(isFutureMonth ? 0 : wfhOffDays, wfhOffHours);

          updateActiveShiftUI();
        });
      }

      // 🎯 INTERACTIVE SIDEBAR WARNING CARD (WITH UN-IGNORE MANAGEMENT)
      const IGNORED_WARNINGS_KEY = `IKG_IGNORED_MISSING_DAYS_${APP_VER}`;

      const actualBreakdownText = (month) =>
        [
          `🏢 ${formatDurFromDec(month.officeHrs, false)}`,
          `🏠 ${formatDurFromDec(month.wfhHrs, false)}`,
          `🏝️ ${formatDurFromDec(month.ptoCreditHrs, false)}`,
          month.eventCreditHrs > 0 ? `🎉 ${formatDurFromDec(month.eventCreditHrs, false)}` : "",
        ].filter(Boolean).join(" | ");

      const MISSING_PUNCH_CODES = new Set(["no-punches", "missing-in", "missing-out", "fix-rejected", "not-synced"]);

      const renderWfhOffLine = (days, hours) => {
        const actualEl = document.getElementById("side-val-actual");
        if (!actualEl) return;
        actualEl.querySelector(".ikg-wfh-off-line")?.remove();
        if (!days) return;
        actualEl.insertAdjacentHTML(
          "beforeend",
          `<div class="ikg-wfh-off-line ikg-fast-tt no-dot tt-right" data-title="${escapeAttr(WFH_EXCLUDED_TIP)}">🏠 not counted · ${days} d · ${formatDurFromDec(hours, false)}</div>`,
        );
      };

      const missingGroupsHtml = (dates, reasonsByDate) => {
        const groups = dates.reduce((acc, d) => {
          const r = reasonsByDate[d] || { code: "no-punches", badge: "NO PUNCH", action: "" };
          const g = acc.get(r.code) || { reason: r, dates: [] };
          return acc.set(r.code, { ...g, dates: [...g.dates, d] });
        }, new Map());
        return [...groups.values()]
          .map(({ reason, dates: ds }) => `
            <div class="ikg-miss-group">
              <div class="ikg-miss-head"><span class="ikg-reason-badge">${reason.badge}</span><b>${ds.length} day${ds.length > 1 ? "s" : ""}</b>${shortfallActionHtml(reason)}</div>
              <div style="display:flex; flex-wrap:wrap; gap:6px;">${ds.map(missingDateChipHtml).join("")}</div>
            </div>`)
          .join("");
      };
      const missingDateChipHtml = (d) => `
          <span style="display:inline-flex; align-items:center; gap:4px; background:rgba(239,68,68,0.2); padding:2px 6px; border-radius:4px; font-size:11px;">
              <b style="color:var(--text-main); font-family:monospace;">${d}</b>
              <button class="ikg-ignore-date-btn" data-date="${d}" style="background:none; border:none; color:var(--text-muted); cursor:pointer; font-size:10px; padding:0 2px; line-height:1;" title="Ignore warning for ${d}">✕</button>
          </span>`;

      const renderMissingDaysWarning = (missingDays = [], reasonsByDate = {}) => {
        let warnContainer = document.getElementById("ikg-missing-days-card");
        let userIgnoredDays = [];
        try { userIgnoredDays = JSON.parse(localStorage.getItem(IGNORED_WARNINGS_KEY) || "[]"); } catch(e){}

        // Filter out user-ignored dates from active warnings
        const activeMissing = missingDays.filter(d => !userIgnoredDays.includes(d));
        const monthIgnored = userIgnoredDays.filter(d => missingDays.includes(d));

        if (activeMissing.length === 0 && monthIgnored.length === 0) {
          if (warnContainer) warnContainer.remove();
          return;
        }

        if (!warnContainer) {
          warnContainer = document.createElement("div");
          warnContainer.id = "ikg-missing-days-card";
          warnContainer.className = "ikg-card";
          warnContainer.style.cssText = "background: rgba(239, 68, 68, 0.08); border: 1px solid var(--danger); margin-top: 16px;";

          const summaryPane = document.querySelector(".ikg-summary-pane");
          if (summaryPane) summaryPane.appendChild(warnContainer);
        }

        // HTML template for un-ignoring dates
        const ignoredBadgesHtml = monthIgnored.map(d => `
          <span style="display:inline-flex; align-items:center; gap:4px; background:var(--bg-elevated); border:1px solid var(--border); padding:2px 6px; border-radius:4px; font-size:11px;">
              <span style="color:var(--text-muted); font-family:monospace;">${d}</span>
              <button class="ikg-unignore-date-btn" data-date="${d}" style="background:none; border:none; color:var(--success); cursor:pointer; font-size:11px; font-weight:bold; padding:0 2px; line-height:1;" title="Restore warning for ${d}">+ Restore</button>
          </span>
        `).join(" ");

        const activeSectionHtml = activeMissing.length > 0 ? `
          <div class="ikg-card-title" style="color: var(--danger); display:flex; align-items:center; gap:6px; margin-bottom:8px;">
              ⚠️ Missing Attendance (${activeMissing.length} Days)
          </div>
          <div style="font-size: 12px; color: var(--text-main); line-height: 1.5; display:flex; flex-direction:column; gap:10px;">
              ${missingGroupsHtml(activeMissing, reasonsByDate)}
          </div>
        ` : `<div style="font-size:12px; color:var(--success); font-weight:600;">✅ All active warnings resolved or ignored.</div>`;

        const ignoredSectionHtml = monthIgnored.length > 0 ? `
          <div style="border-top:1px solid var(--border); margin-top:12px; padding-top:8px;">
              <details style="cursor:pointer;">
                  <summary style="font-size:11px; color:var(--text-muted); font-weight:600; user-select:none;">🙈 Ignored Warnings (${monthIgnored.length})</summary>
                  <div style="margin-top:8px; display:flex; flex-wrap:wrap; gap:6px;">${ignoredBadgesHtml}</div>
              </details>
          </div>
        ` : '';

        warnContainer.innerHTML = activeSectionHtml + ignoredSectionHtml;

        // 🎯 EVENT LISTENERS FOR IGNORE / UN-IGNORE BUTTONS
        warnContainer.querySelectorAll(".ikg-ignore-date-btn").forEach(btn => {
          btn.addEventListener("click", (e) => {
            const dateToIgnore = e.target.getAttribute("data-date");
            if (!dateToIgnore) return;

            let list = [];
            try { list = JSON.parse(localStorage.getItem(IGNORED_WARNINGS_KEY) || "[]"); } catch(err){}
            if (!list.includes(dateToIgnore)) list.push(dateToIgnore);
            localStorage.setItem(IGNORED_WARNINGS_KEY, JSON.stringify(list));

            alert(
              `Attendance Pro:\n\n` +
              `Warning for [${dateToIgnore}] has been suppressed.\n\n` +
              `If you want to un-ignore this date later, expand the "🙈 Ignored Warnings" section at the bottom of the warning card and click "Restore".`
            );

            renderCalendar();
          });
        });

        warnContainer.querySelectorAll(".ikg-unignore-date-btn").forEach(btn => {
          btn.addEventListener("click", (e) => {
            const dateToRestore = e.target.getAttribute("data-date");
            if (!dateToRestore) return;

            let list = [];
            try { list = JSON.parse(localStorage.getItem(IGNORED_WARNINGS_KEY) || "[]"); } catch(err){}
            list = list.filter(d => d !== dateToRestore);
            localStorage.setItem(IGNORED_WARNINGS_KEY, JSON.stringify(list));

            renderCalendar();
          });
        });
      };

      function renderSettings() {
        const settings = getSettings();
        const soundSelect = document.getElementById("set-sound");

        if (soundSelect) {
          soundSelect.value = settings.soundType;
          if (soundSelect.selectedIndex === -1) {
            soundSelect.value = DEFAULT_SOUND;
            settings.soundType = DEFAULT_SOUND;
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
          }
        }

        const volSlider = document.getElementById("set-volume");
        if (volSlider) {
          volSlider.value = settings.volume !== undefined ? settings.volume : 0.8;
          document.getElementById("set-volume-val").innerText =
            `${Math.round(volSlider.value * 100)}%`;
        }

        const overrideCheckbox = document.getElementById("set-use-overrides");
        if (overrideCheckbox) {
          overrideCheckbox.checked = settings.useManualOverrides !== false;
        }

        // 🎯 NEW: WFH Toggle State Binding
        const wfhCheckbox = document.getElementById("set-include-wfh");
        if (wfhCheckbox) {
          wfhCheckbox.checked = settings.includeWfhInHours !== false;
        }

        const syncDaysEl = document.getElementById("set-sync-days");
        if (syncDaysEl) syncDaysEl.value = settings.syncDays || 7;

        const manualShiftEl = document.getElementById("set-manual-shift");
        if (manualShiftEl) manualShiftEl.value = settings.manualShift || "auto";

        const uploadWrap = document.getElementById("set-upload-wrap");
        const fileNameEl = document.getElementById("set-file-name");

        if (settings.soundType === "custom") {
          uploadWrap.classList.add("visible");
          if (settings.mp3Name)
            fileNameEl.innerText = `Current Audio: ${settings.mp3Name}`;
        } else {
          uploadWrap.classList.remove("visible");
        }

        document.getElementById("set-use-flex").checked = settings.useFlexDef;
        document.getElementById("set-show-secs").checked = settings.showSeconds;
        document.getElementById("set-auto-alarm").checked = settings.autoSetAlarm;
        document.getElementById("set-snooze").value = settings.snoozeMins;
        document.getElementById("set-snooze-unit").value =
          settings.snoozeUnit || "m";
        document.getElementById("set-trigger-unit").value =
          settings.triggerUnit || "m";
        document.getElementById("set-triggers").value =
          settings.triggers.join(", ");

        document.getElementById("set-img-type").value = settings.alarmImgType;
        document.getElementById("set-pulse-speed").value = settings.pulseSpeed;

        const imgWrap = document.getElementById("set-img-upload-wrap");
        const imgPreview = document.getElementById("set-img-preview");

        if (settings.alarmImgType === "custom") {
          imgWrap.classList.add("visible");
          if (settings.alarmImgName)
            document.getElementById("set-img-name").innerText =
              settings.alarmImgName;
          IKG_DB.get("custom_alarm_img").then((data) => {
            imgPreview.src = data || "https://attendance.iki-utl.cc/favicon.png";
          });
        } else {
          imgWrap.classList.remove("visible");
          imgPreview.src = DEFAULT_GIF_URL;
        }
      }

      // --- DATA AUDIT FIX (8.5h Target Alignment) ---
      async function renderAudit(localCache) {
        const targetY = currentAuditMonth ? parseInt(currentAuditMonth.split('-')[0], 10) : new Date().getFullYear();
        try { await ensureHolidaysSecured(targetY); } catch(e) { return; }
        currentAuditMonth = populateMonthSelect('ikg-audit-month', localCache, currentAuditMonth);

        const dayNotes = JSON.parse(localStorage.getItem(DAY_NOTES_KEY) || "{}");
        const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
        const allDates = [...new Set([
            ...Object.keys(localCache).filter((d) => localCache[d] && localCache[d].workHours),
            ...Object.keys(dayNotes).filter((d) => dayNotes[d] && (dayNotes[d].isPTO || dayNotes[d].isPartialPTO)),
            ...Object.keys(overrides).filter((d) => overrides[d] && (overrides[d].manualIn || overrides[d].manualOut || overrides[d].isIgnored))
        ])].sort().reverse();

        let filteredDates = [];
        const todayObj = new Date(); todayObj.setHours(0, 0, 0, 0);
        const pad = (n) => String(n).padStart(2, "0");
        const todayStr = `${todayObj.getFullYear()}-${pad(todayObj.getMonth() + 1)}-${pad(todayObj.getDate())}`;

        if (currentAuditRange === "7D") {
          let iterDate = new Date(todayObj); let wDaysCount = 1;
          if (iterDate.getDay() === 0 || iterDate.getDay() === 6) wDaysCount = 0;
          while (wDaysCount < 7) { iterDate.setDate(iterDate.getDate() - 1); if (iterDate.getDay() !== 0 && iterDate.getDay() !== 6) wDaysCount++; }
          filteredDates = allDates.filter((d) => new Date(d) >= iterDate);
        } else if (currentAuditRange === "30D") {
          const cutoff = new Date(todayObj.getTime() - 29 * 86400000);
          filteredDates = allDates.filter((d) => new Date(d) >= cutoff);
        } else if (currentAuditRange === "MONTH") { filteredDates = allDates.filter((d) => d.startsWith(currentAuditMonth)); }
        else if (currentAuditRange === "CUSTOM") {
          const rStart = auditCalInstance ? auditCalInstance.rangeStart : null;
          const rEnd = auditCalInstance ? auditCalInstance.rangeEnd : null;
          filteredDates = allDates.filter((d) => { const cur = parseLocalDate(d); if (rStart && cur < rStart) return false; if (rEnd && cur > rEnd) return false; return true; });
        } else if (currentAuditRange === "ALL") { filteredDates = allDates; }

        // Update Table Header to 8.5h
        const tableHeader = document.querySelector(".audit-table thead tr");
        if (tableHeader) {
          tableHeader.innerHTML = `
            <th>Date</th>
            <th>Clock-In</th>
            <th>Clock-Out</th>
            <th>Total Shift</th>
            <th>Flex (Vs 9h Base)</th>
          `;
        }

        const tbody = document.getElementById("audit-table-body");
        if (!tbody) return; let html = ""; const snapshot = IKG_DataStore.buildSnapshot();

        filteredDates.forEach((dateStr) => {
          const evalDay = evaluateDay(IKG_DataStore.getDayContext(dateStr, snapshot));

          if (evalDay.effStart || evalDay.actualHrs > 0 || evalDay.isIgnored || evalDay.ptoHrs > 0) {
            const isToday = dateStr === todayStr;
            const exactHrs = evalDay.actualHrs;

            // Flex calculation using 8.5h base target
            const exactFlexHrs = (isToday || evalDay.isYesterdayGrace || evalDay.isIgnored) ? 0 : evalDay.flexHrs;
            const flexStr = exactFlexHrs === 0 ? "-" : formatDurFromDec(exactFlexHrs, true);

            const startDisplay = evalDay.effStart ? formatTime(evalDay.effStart) : "--:--";
            const endDisplay = evalDay.effEnd ? formatTime(evalDay.effEnd) : "--:--";

            let reasonHtml = evalDay.isPartialPTO ? `<div style="font-size:11px; color:var(--pto); font-weight:600; margin-top:4px;">inc. +${evalDay.ptoHrs}h ${evalDay.ptoType}${ptoCreditNote(evalDay)}</div>` : '';
            if (evalDay.isSpoofed) reasonHtml += `<div style="font-size:10px; color:var(--warn); margin-top:4px;">(Manual Override)</div>`;
            if (evalDay.isYesterdayGrace) reasonHtml += `<div style="font-size:10px; color:var(--text-muted); margin-top:4px;">⏳ Lag Grace (Excluded from Net)</div>`;
            if (evalDay.isIgnored) reasonHtml += `<div style="font-size:10px; color:var(--danger); margin-top:4px;">⚠️ Ignored (Excluded from Net)</div>`;
            if (evalDay.isPublicHoliday) reasonHtml += `<div style="font-size:10px; color:var(--primary); margin-top:4px;">🎊 ${evalDay.holidayName}</div>`;
            if (evalDay.isWFH) reasonHtml += `<div style="font-size:10px; color:var(--primary); margin-top:4px;">🏠 Work From Home (GAS)</div>`;

            html += `
                <tr>
                    <td>${dateStr}</td>
                    <td>${startDisplay}</td>
                    <td>${endDisplay}</td>
                    <td>${formatDurFromDec(exactHrs, false)}</td>
                    <td style="color:${toneColor(evalDay.toneGrade)}; font-weight:bold; line-height: 1.4;">
                        ${flexStr} ${reasonHtml}
                    </td>
                </tr>`;
          }
        });
        tbody.innerHTML = html;
      }

    // --- ANALYTICS FIX ---
      const LEGEND_ITEMS = [
        [`<span class="ikg-heat-sq" style="background:${TONE_COLORS.deficit}"></span><span class="ikg-heat-sq" style="background:${TONE_COLORS.acceptable}"></span><span class="ikg-heat-sq" style="background:${TONE_COLORS.surplus}"></span>`, "short · ok · surplus"],
        [`<span class="ikg-heat-sq" style="background:var(--pto)"></span>`, "full leave"],
        [`<span class="ikg-heat-sq" style="background:${visualBackground({ fill: TONE_COLORS.surplus, ptoShare: 0.4 })}"></span>`, "partial leave (purple corner = leave share)"],
        [`<span class="ikg-heat-sq is-pending" style="background:var(--bg-elevated)"></span>`, "leave awaiting approval"],
        [`<span class="ikg-heat-sq" style="background:${TONE_COLORS.event}"></span>`, "🎉 event day (attendance only)"],
        ["🏠", "WFH"],
        [`<span class="ikg-heat-sq is-norecord"></span>`, "no record (older than the attendance system keeps)"],
        [`<span class="ikg-heat-sq is-rest" style="background:var(--bg-elevated)"></span>`, "weekend / holiday"],
      ];
      const legendHtml = (items) => items.map(([swatch, label]) => `<span>${swatch} ${label}</span>`).join("");
      const HEATMAP_LEGEND_HTML = legendHtml(LEGEND_ITEMS);
      const LEDGER_LEGEND_HTML = legendHtml([LEGEND_ITEMS[0], LEGEND_ITEMS[2], LEGEND_ITEMS[3], [`<span style="display:inline-block; width:12px; height:12px; border-radius:50%; border:2.5px solid var(--primary); box-sizing:border-box;"></span>`, "ring = 🏠 WFH or 🎉 event"]]);

      let heatmapScrollKey = "";

      const heatmapRangeEnd = (todayStr) => {
        if (currentStatsRange === "MONTH" && currentStatsMonth) {
          const [y, m] = currentStatsMonth.split("-").map(Number);
          const monthEnd = toYMD(new Date(y, m, 0));
          return monthEnd < todayStr ? monthEnd : todayStr;
        }
        if (currentStatsRange === "CUSTOM" && statsCalInstance?.rangeEnd) {
          const end = toYMD(statsCalInstance.rangeEnd);
          return end < todayStr ? end : todayStr;
        }
        return todayStr;
      };

      const heatmapEmptyHtml = () => {
        if (isFetchingData) return "⏳ Syncing your attendance…";
        if (!authToken) return "🔒 Waiting for sign-in…";
        return `No working days in this range${currentStatsRange !== "ALL" ? `<button type="button" data-hm-show-all>Show all time</button>` : ""}`;
      };

      const heatmapCellHtml = (dStr, evalDay, { localCache, oldestRecordStr }) => {
        const hidden = `<div class="ikg-heat-sq is-hidden"></div>`;
        if (evalDay.isFuture && !evalDay.isFullPTO && !evalDay.isPartialPTO && !evalDay.pendingPTO) return hidden;
        const isRest = (evalDay.isWeekend || evalDay.isPublicHoliday) && !(evalDay.actualHrs > 0) && !evalDay.isFullPTO;
        const hasNoRecord = !isRest && !evalDay.isFullPTO && localCache[dStr] === undefined && dStr < oldestRecordStr;
        const dayNum = `<div class="heat-date">${Number(dStr.slice(8))}</div>`;
        if (isRest || hasNoRecord) {
          const title = hasNoRecord ? `${dStr} · No record — older than the attendance system keeps` : `${dStr} · ${evalDay.holidayName || "Weekend"}`;
          return `<div class="ikg-heat-sq ${isRest ? "is-rest" : "is-norecord"}" style="background:var(--bg-elevated);" title="${escapeAttr(title)}">${dayNum}</div>`;
        }
        const v = calendarVisual(evalDay);
        const classes = ["ikg-heat-sq", v.muted ? "is-muted" : "", v.marks ? "has-marks" : "", v.pending ? "is-pending" : ""].filter(Boolean).join(" ");
        const value = v.text || (evalDay.effectiveHrs > 0 ? evalDay.effectiveHrs.toFixed(1) : evalDay.status === "pending" ? "⌛" : "");
        const marks = v.marks ? `<div class="heat-marks">${v.marks}</div>` : "";
        return `<div class="${classes}" style="background:${visualBackground(v)};" data-date="${dStr}" data-jump="${dStr}">${dayNum}${marks}<div>${value}</div></div>`;
      };

      const HEATMAP_WIDTH_KEY = "IKG_HM_WEEK_WIDTH";
      const HEATMAP_NARROW_PX = 34;
      const readHeatmapWidth = () => {
        try {
          return Number(localStorage.getItem(HEATMAP_WIDTH_KEY)) || IkgWorkRules.HEATMAP_WIDTH_DEFAULT;
        } catch {
          return IkgWorkRules.HEATMAP_WIDTH_DEFAULT;
        }
      };
      let heatmapSizing = null;
      const applyHeatmapWidth = () => {
        const wrapper = document.getElementById("ikg-heatmap-wrapper");
        if (!wrapper || !heatmapSizing) return;
        const { cellPx } = IkgWorkRules.heatmapLayout({ ...heatmapSizing, minWidthPx: readHeatmapWidth(), maxWidthPx: heatmapSizing.cellH });
        wrapper.style.setProperty("--hm-cell-w", `${cellPx}px`);
        wrapper.style.setProperty("--hm-cell-h", `${heatmapSizing.cellH}px`);
        wrapper.classList.toggle("is-narrow", cellPx < HEATMAP_NARROW_PX);
      };

      const renderHeatmap = ({ localCache, snapshot, filteredDates, todayStr }) => {
        const wrapper = document.getElementById("ikg-heatmap-wrapper");
        const scroller = document.getElementById("ikg-heatmap-scroller");
        const grid = document.getElementById("ikg-heatmap-grid");
        const months = document.getElementById("ikg-heatmap-months");
        const empty = document.getElementById("ikg-heatmap-empty");
        document.getElementById("ikg-heatmap-legend").innerHTML = HEATMAP_LEGEND_HTML;

        if (!filteredDates.length) {
          scroller.hidden = true;
          empty.hidden = false;
          empty.classList.toggle("is-syncing", isFetchingData);
          empty.innerHTML = heatmapEmptyHtml();
          return;
        }
        scroller.hidden = false;
        empty.hidden = true;

        const firstStr = filteredDates[0];
        const rangeEnd = heatmapRangeEnd(todayStr);
        const lastData = filteredDates[filteredDates.length - 1];
        const lastStr = lastData > rangeEnd ? lastData : rangeEnd;
        const columns = IkgWorkRules.weekColumns(firstStr, lastStr);
        const heightCap = Math.floor((scroller.clientHeight - 16 - 4 - 6 * 4 - 8) / 7);
        heatmapSizing = {
          weeks: columns.length,
          availablePx: Math.max(0, scroller.clientWidth - 40),
          cellH: Math.max(IkgWorkRules.HEATMAP_CELL_MIN, Math.min(IkgWorkRules.HEATMAP_CELL_MAX, heightCap)),
        };
        applyHeatmapWidth();

        const scrollKey = `${currentStatsRange}|${currentStatsMonth}|${firstStr}|${lastStr}`;
        const wasAtEnd = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 8;
        const oldestRecordStr = toYMD(new Date(Date.now() - ATTENDANCE_API_WINDOW_DAYS * 86400000));
        const spansYears = firstStr.slice(0, 4) !== lastStr.slice(0, 4);
        const labels = [];
        const cells = [];
        columns.forEach((week, colIdx) => {
          const labelDate = colIdx === 0 ? week.find((d) => d >= firstStr) || week[0] : week.find((d) => d.endsWith("-01"));
          if (labelDate) {
            const [y, m] = labelDate.split("-").map(Number);
            const name = new Date(y, m - 1, 1).toLocaleString("default", { month: "short" });
            const isYearMark = spansYears && (m === 1 || colIdx === 0);
            labels.push(`<div class="${isYearMark ? "hm-year" : ""}">${name}${isYearMark ? ` '${String(y).slice(2)}` : ""}</div>`);
          } else {
            labels.push("<div></div>");
          }
          week.forEach((dStr) => {
            if (dStr < firstStr || dStr > lastStr) cells.push(`<div class="ikg-heat-sq is-hidden"></div>`);
            else cells.push(heatmapCellHtml(dStr, evaluateDay(IKG_DataStore.getDayContext(dStr, snapshot)), { localCache, oldestRecordStr }));
          });
        });
        months.innerHTML = labels.join("");
        grid.innerHTML = cells.join("");

        if (scrollKey !== heatmapScrollKey || wasAtEnd) scroller.scrollLeft = scroller.scrollWidth;
        heatmapScrollKey = scrollKey;
      };

      const WEEKLY_CHART_FROM_DAYS = 120;
      const MONTHLY_CHART_FROM_DAYS = 730;
      const CHART_BUCKET_KEY = "IKG_CHART_BUCKET";
      const CHART_BUCKETS = ["auto", "day", "week", "month"];
      const readChartBucket = () => {
        try {
          const saved = localStorage.getItem(CHART_BUCKET_KEY);
          return CHART_BUCKETS.includes(saved) ? saved : "auto";
        } catch {
          return "auto";
        }
      };
      const BUCKET_NAMES = Object.freeze({ day: "day", week: "week", month: "month" });
      const autoBucketFor = (dayCount) => {
        if (dayCount > MONTHLY_CHART_FROM_DAYS) return "month";
        return dayCount > WEEKLY_CHART_FROM_DAYS ? "week" : "day";
      };
      const chartBucketFor = (dayCount) => {
        const chosen = readChartBucket();
        return chosen === "auto" ? autoBucketFor(dayCount) : chosen;
      };
      const periodLabel = (periodStart, bucket) => {
        const [y, m, d] = periodStart.split("-").map(Number);
        if (bucket === "month") return `${new Date(y, m - 1, 1).toLocaleString("default", { month: "short" })} '${String(y).slice(2)}`;
        return `Wk ${m}/${d}`;
      };
      const WEEK_ACCEPTABLE_SHORT_PER_DAY_HRS = IkgWorkRules.GROSS_SHIFT_HRS - IkgWorkRules.GRADE_THRESHOLDS.acceptable;

      async function renderAnalytics(localCache) {
        const targetY = currentStatsMonth ? parseInt(currentStatsMonth.split('-')[0], 10) : new Date().getFullYear();
        try { await ensureHolidaysSecured(targetY); } catch(e) { return; }
        currentStatsMonth = populateMonthSelect('ikg-stats-month', localCache, currentStatsMonth);

        const dayNotes = JSON.parse(localStorage.getItem(DAY_NOTES_KEY) || "{}");
        const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");

        const allDates = [
          ...new Set([
            ...Object.keys(localCache).filter((d) => localCache[d] && localCache[d].workHours),
            ...Object.keys(dayNotes).filter((d) => dayNotes[d] && (dayNotes[d].isPTO || dayNotes[d].isPartialPTO)),
            ...Object.keys(overrides).filter((d) => overrides[d] && (overrides[d].manualIn || overrides[d].manualOut || overrides[d].isIgnored))
          ])
        ].sort();

        let filteredDates = [];
        const todayObj = new Date();
        todayObj.setHours(0, 0, 0, 0);

        const pad = (n) => String(n).padStart(2, "0");
        const todayStr = `${todayObj.getFullYear()}-${pad(todayObj.getMonth() + 1)}-${pad(todayObj.getDate())}`;

        if (currentStatsRange === "7D") {
          let iterDate = new Date(todayObj);
          let wDaysCount = 1;
          if (iterDate.getDay() === 0 || iterDate.getDay() === 6) wDaysCount = 0;
          while (wDaysCount < 7) {
            iterDate.setDate(iterDate.getDate() - 1);
            if (iterDate.getDay() !== 0 && iterDate.getDay() !== 6) wDaysCount++;
          }
          filteredDates = allDates.filter((d) => new Date(d) >= iterDate);
        } else if (currentStatsRange === "30D") {
          const cutoff = new Date(todayObj.getTime() - 29 * 86400000);
          filteredDates = allDates.filter((d) => new Date(d) >= cutoff);
        } else if (currentStatsRange === "1Y") {
          const cutoffStr = toYMD(new Date(todayObj.getFullYear() - 1, todayObj.getMonth(), todayObj.getDate() + 1));
          filteredDates = allDates.filter((d) => d >= cutoffStr);
        } else if (currentStatsRange === "MONTH") {
          filteredDates = allDates.filter((d) => d.startsWith(currentStatsMonth));
        } else if (currentStatsRange === "CUSTOM") {
          const rStart = statsCalInstance ? statsCalInstance.rangeStart : null;
          const rEnd = statsCalInstance ? statsCalInstance.rangeEnd : null;
          filteredDates = allDates.filter((d) => {
            const cur = parseLocalDate(d);
            if (rStart && cur < rStart) return false;
            if (rEnd && cur > rEnd) return false;
            return true;
          });
        } else if (currentStatsRange === "ALL") {
          filteredDates = allDates;
        }

        const settings = getSettings();
        let inMsArr = [];
        let outMsArr = [];
        let shiftHrsArr = [];

        // 🎯 NEW: Added Day trackers for WFH and Office
        let filterTotalDays = 0, filterTotalHours = 0, filterTargetHours = 0, filterFullPTODays = 0, filterPartialPTODays = 0;
        let filterWFHHours = 0, filterOfficeHours = 0, filterPTOHours = 0;
        let filterWFHDays = 0, filterOfficeDays = 0;

        const snapshot = IKG_DataStore.buildSnapshot();

        const rangeRows = [];
        filteredDates.forEach((dateStr) => {
          const evalDay = evaluateDay(IKG_DataStore.getDayContext(dateStr, snapshot));
          const hrs = evalDay.actualHrs;
          const countedReason = IkgWorkRules.countedReason(evalDay);
          rangeRows.push({ ...evalDay, countedReason, isCounted: IkgWorkRules.isCountedReason(countedReason) });

          if (!evalDay.isFullPTO && !evalDay.isIgnored && hrs > 0) {
            if (dateStr !== todayStr || evalDay.isGoalMet) {
              if (evalDay.effStart && evalDay.effEnd) {
                const start = new Date(evalDay.effStart);
                const end = new Date(evalDay.effEnd);
                inMsArr.push(
                  start.getHours() * 3600000 +
                    start.getMinutes() * 60000 +
                    start.getSeconds() * 1000,
                );
                outMsArr.push(
                  end.getHours() * 3600000 +
                    end.getMinutes() * 60000 +
                    end.getSeconds() * 1000,
                );
              }
              shiftHrsArr.push(hrs);
            }
          }
        });

        const getMean = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
        const getMedian = (arr) => {
          if (!arr.length) return NaN;
          const s = [...arr].sort((a, b) => a - b);
          const mid = Math.floor(s.length / 2);
          return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
        };
        const getStdDev = (arr, mean) => {
          if (arr.length <= 1) return 0;
          const variance = arr.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / arr.length;
          return Math.sqrt(variance);
        };
        const getRange = (arr) => arr.length ? Math.max(...arr) - Math.min(...arr) : NaN;
        const getMode = (arr) => {
          if (!arr.length) return NaN;
          const counts = {};
          let maxCount = 0;
          let modeVal = arr[0];
          arr.forEach((v) => {
            const binned = Math.round(v * 10) / 10;
            counts[binned] = (counts[binned] || 0) + 1;
            if (counts[binned] > maxCount) {
              maxCount = counts[binned];
              modeVal = binned;
            }
          });
          return modeVal;
        };

        const meanShift = getMean(shiftHrsArr);

        document.getElementById("habit-val-in-mean").innerText = msToTimeString(getMean(inMsArr));
        document.getElementById("habit-val-in-med").innerText = msToTimeString(getMedian(inMsArr));
        document.getElementById("habit-val-out-mean").innerText = msToTimeString(getMean(outMsArr));
        document.getElementById("habit-val-out-med").innerText = msToTimeString(getMedian(outMsArr));
        document.getElementById("habit-val-hrs-mean").innerText = isNaN(meanShift) ? "--" : formatDurFromDec(meanShift, false);
        document.getElementById("habit-val-hrs-med").innerText = isNaN(getMedian(shiftHrsArr)) ? "--" : formatDurFromDec(getMedian(shiftHrsArr), false);
        document.getElementById("habit-val-hrs-mode").innerText = isNaN(getMode(shiftHrsArr)) ? "--" : `~${getMode(shiftHrsArr).toFixed(1)}h`;
        document.getElementById("habit-val-hrs-std").innerText = isNaN(getStdDev(shiftHrsArr, meanShift)) ? "--" : `±${formatDurFromDec(getStdDev(shiftHrsArr, meanShift), false)}`;
        document.getElementById("habit-val-hrs-range").innerText = isNaN(getRange(shiftHrsArr)) ? "--" : formatDurFromDec(getRange(shiftHrsArr), false);

        const rangeSummary = IkgWorkRules.summarizeMonth(rangeRows);
        filterTotalDays = rangeSummary.workedDays;
        filterTotalHours = rangeSummary.actualHrs;
        filterTargetHours = rangeSummary.targetHrs;
        filterFullPTODays = rangeSummary.fullPtoDays;
        filterPartialPTODays = rangeSummary.partialPtoDays;
        filterOfficeDays = rangeSummary.officeDays;
        filterWFHDays = rangeSummary.wfhDays;
        filterOfficeHours = rangeSummary.officeHrs;
        filterWFHHours = rangeSummary.wfhHrs;
        filterPTOHours = safeFloat(rangeSummary.ptoCreditHrs + rangeSummary.eventCreditHrs);

        const titleMap = {
          "7D": "Past 7 Working Days",
          "30D": "Past 30 Days",
          "1Y": "Past 12 Months",
          MONTH: `${currentStatsMonth} Totals`,
          CUSTOM: "Custom Range Totals",
          ALL: "Lifetime System Stats",
        };
        const summaryTitle = document.getElementById("stats-summary-title");
        if (summaryTitle) summaryTitle.innerText = titleMap[currentStatsRange] || "System Stats";

        // 🎯 NEW: Sub-render arrays for Analytics Explicit Breakdown
        let filterSubDays = [];
        if (filterOfficeDays > 0) filterSubDays.push(`🏢 ${filterOfficeDays}`);
        if (filterWFHDays > 0) filterSubDays.push(`🏠 ${filterWFHDays}`);
        let filterPtoTxt = [];
        if (filterFullPTODays > 0) filterPtoTxt.push(`${filterFullPTODays} Full`);
        if (filterPartialPTODays > 0) filterPtoTxt.push(`${filterPartialPTODays} Part`);
        if (filterPtoTxt.length > 0) filterSubDays.push(`🏝️ ${filterPtoTxt.join(', ')}`);

        // 🎯 Use flex-column to force strict rightward alignment
        let filterDaysHtml = `<div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;"><div style="white-space:nowrap;">${filterTotalDays}</div>`;
        if (filterSubDays.length > 0) {
            filterDaysHtml += `<div style="font-size:10px; color:var(--text-muted); font-weight:500; text-align:right;">${filterSubDays.join(' | ')}</div>`;
        }
        filterDaysHtml += `</div>`;

        const allDaysEl = document.getElementById("all-val-days");
        allDaysEl.innerHTML = filterDaysHtml;
        if (allDaysEl.parentElement) {
            allDaysEl.parentElement.style.alignItems = "flex-start"; // Align to top
            allDaysEl.parentElement.style.gap = "12px"; // Prevent text collision
        }

        const allActualEl = document.getElementById("all-val-hours");
        allActualEl.innerHTML = `
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
                <div style="white-space:nowrap;">${formatDurFromDec(filterTotalHours, false)}</div>
                <div style="font-size:10px; color:var(--text-muted); font-weight:500; text-align:right;">🏢 ${formatDurFromDec(filterOfficeHours, false)} | 🏠 ${formatDurFromDec(filterWFHHours, false)} | 🏝️ ${formatDurFromDec(filterPTOHours, false)}</div>
            </div>`;
        if (allActualEl.parentElement) {
            allActualEl.parentElement.style.alignItems = "flex-start";
            allActualEl.parentElement.style.gap = "12px";
        }

        document.getElementById("all-val-target").innerText = formatDurFromDec(filterTargetHours, false);
        document.getElementById("all-val-first").innerText = filteredDates.length > 0 ? filteredDates[0] : "--";

        const canvasContainer = document.querySelector(".ikg-canvas-container");
        const heatmapWrapper = document.getElementById("ikg-heatmap-wrapper");

        if (currentAnalyticsView === "GRID") {
          canvasContainer.style.display = "none";
          heatmapWrapper.style.display = "flex";
          const hiddenBucket = document.getElementById("ikg-chart-bucket");
          hiddenBucket.style.visibility = "hidden";
          hiddenBucket.disabled = true;
          renderHeatmap({ localCache, snapshot, filteredDates, todayStr });
        } else {
          canvasContainer.style.display = "block";
          heatmapWrapper.style.display = "none";
          const bucketSelect = document.getElementById("ikg-chart-bucket");
          bucketSelect.style.visibility = "";
          bucketSelect.disabled = false;
          bucketSelect.value = readChartBucket();
          bucketSelect.options[0].textContent = `Auto (${BUCKET_NAMES[autoBucketFor(filteredDates.length)]})`;
          const dataItems = [];
          const labels = [];

          const bucket = chartBucketFor(filteredDates.length);
          if (bucket !== "day") {
            IkgWorkRules.bucketByPeriod(rangeRows.filter((r) => r.isCounted), bucket).forEach((w) => {
              const shortHrs = w.baselineHrs - w.effectiveHrs;
              const isGoalMet = shortHrs <= 0;
              const periodTone = isGoalMet ? "surplus" : shortHrs <= WEEK_ACCEPTABLE_SHORT_PER_DAY_HRS * w.days ? "acceptable" : "deficit";
              labels.push(periodLabel(w.periodStart, bucket));
              dataItems.push({
                dateStr: w.periodStart, isWeek: true, days: w.days, baselineHrs: w.baselineHrs,
                val: w.actualHrs, pto: 0, ptoCredit: Math.max(0, safeFloat(w.effectiveHrs - w.actualHrs)), effectiveHrs: w.effectiveHrs,
                isGoalMet, color: TONE_COLORS[periodTone], marks: "",
              });
            });
            drawNativeChart("ikg-main-chart", labels, dataItems);
            return;
          }

          filteredDates.forEach((dStr) => {
            const d = new Date(dStr);
            const isDense = filteredDates.length > 60;
            const evalDay = evaluateDay(IKG_DataStore.getDayContext(dStr, snapshot));
            const visual = calendarVisual(evalDay);

            labels.push(
              isDense
                ? `${d.getMonth() + 1}/${d.getDate()}`
                : `${d.toLocaleString("default", { month: "short" })} ${d.getDate()}`
            );

            dataItems.push({
              dateStr: dStr,
              val: evalDay.actualHrs,
              pto: evalDay.ptoHrs,
              ptoCredit: evalDay.ptoCredit,
              effectiveHrs: evalDay.effectiveHrs,
              isGoalMet: evalDay.isGoalMet,
              isFullPTO: evalDay.isFullPTO,
              ptoWindowLabel: evalDay.ptoWindowLabel,
              ptoDescription: evalDay.ptoDescription,
              color: evalDay.isFullPTO ? "var(--pto)" : visual.fill,
              marks: visual.marks,
              pending: visual.pending,
              isSpoofed: evalDay.isSpoofed,
              isIgnored: evalDay.isIgnored,
              isWFH: evalDay.isWFH,
              ptoType: evalDay.ptoType,
            });
          });

          drawNativeChart("ikg-main-chart", labels, dataItems);
        }
      }

      // ==========================================
  // ACTIVE VISIBILITY GLOW TIMER CONTROLLER
  // ==========================================
  const ActiveGlowTracker = {
    accumulatedMs: 0,
    targetMs: 8000, // 8 seconds of active viewing required
    intervalId: null,

    start: function (onComplete) {
      this.stop(); // Clear any existing timer
      this.accumulatedMs = 0;

      const tick = () => {
        // Only accumulate time when the tab is actively visible to the user!
        if (document.visibilityState === "visible") {
          this.accumulatedMs += 200;
          if (this.accumulatedMs >= this.targetMs) {
            this.stop();
            if (typeof onComplete === "function") onComplete();
          }
        }
      };

      this.intervalId = setInterval(tick, 200);
    },

    stop: function () {
      if (this.intervalId) {
        clearInterval(this.intervalId);
        this.intervalId = null;
      }
    }
  };

      function buildUI() {
        // 🎯 DYNAMIC VERSION EXTRACTION (Tampermonkey Native API)
        let SCRIPT_VER = "v7.120";
        try {
          if (typeof GM_info !== "undefined" && GM_info && GM_info.script && GM_info.script.version) {
            SCRIPT_VER = GM_info.script.version.startsWith("v") ? GM_info.script.version : `v${GM_info.script.version}`;
          }
        } catch (e) {}

        // 🎯 UNIVERSAL VERSION BADGE INJECTOR
        const injectVerBadge = () => {
          if (document.getElementById("ikg-ver-badge")) return true;

          const titleContainer =
            document.querySelector(".ikg-title-area") ||
            document.querySelector("#ikg-modal-header > div:first-child");

          if (titleContainer) {
            const badge = document.createElement("span");
            badge.id = "ikg-ver-badge";
            badge.style.cssText = "font-size:11px; font-weight:700; color:var(--text-muted); background:var(--bg-base); border:1px solid var(--border); padding:2px 8px; border-radius:12px; margin-left:8px; font-family:monospace; line-height:1.2; display:inline-block !important; vertical-align:middle; cursor:pointer;";
            badge.title = "View Changelog";
            badge.innerText = SCRIPT_VER;
            badge.addEventListener("click", () => {
              document.getElementById("tab-changelog")?.click();
            });
            titleContainer.appendChild(badge);
            IkgLog.info(`✅ Bound Version Badge to Header: ${SCRIPT_VER}`);
            return true;
          }
          return false;
        };

        if (!injectVerBadge() && document.body) {
          const verObserver = new MutationObserver((mutations, obs) => {
            if (injectVerBadge()) obs.disconnect(); // Stop watching once bound
          });
          verObserver.observe(document.body, { childList: true, subtree: true });
        }

        IkgLog.info(`[UI Engine] Initializing Dashboard UI (${SCRIPT_VER})...`);

        if (document.getElementById("ikg-fab")) {
          injectVerBadge();
          return;
        }

        const fab = document.createElement("button");
        fab.id = "ikg-fab";
        fab.innerHTML = "📊 Dashboard";
        document.body.appendChild(fab);

        const backdrop = document.createElement("div");
        backdrop.id = "ikg-modal-backdrop";
        backdrop.innerHTML = `
                <div id="ikg-modal">
                                <div id="ikg-sound-toast" class="snd-toast" role="status" aria-labelledby="snd-title" hidden>
                                    <div class="snd-head">
                                        <div class="snd-disc" aria-hidden="true"></div>
                                        <div class="snd-meta">
                                            <div id="snd-title" class="snd-kicker">New alarm sound</div>
                                            <div class="snd-name">Wendy Wander</div>
                                            <div class="snd-sub">我想和你一起 · 2:30</div>
                                        </div>
                                        <div class="snd-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
                                        <button id="snd-later" class="snd-x" type="button" aria-label="Decide later">&times;</button>
                                    </div>
                                    <div class="snd-actions">
                                        <button id="snd-preview" class="snd-btn" type="button" aria-pressed="false">▶ Preview</button>
                                        <button id="snd-accept" class="snd-btn snd-btn--primary" type="button">Use it</button>
                                    </div>
                                    <button id="snd-keep" class="snd-keep" type="button">Keep my old sound</button>
                                </div>
                    <header id="ikg-modal-header">
                        <div class="ikg-title-area" style="display: flex !important; align-items: center !important; gap: 8px !important; white-space: nowrap !important;">
                            <img src="favicon.png" style="width: 28px; height: 28px; background: var(--primary); border-radius: 6px; flex-shrink: 0; object-fit: contain;" alt="IKG Logo">
                            <span style="font-size:18px; font-weight:700; color:var(--text-main);">Attendance Pro</span>
                            <span id="ikg-ver-badge" title="View Changelog" style="font-size:11px; font-weight:700; color:var(--text-muted); background:var(--bg-base); border:1px solid var(--border); padding:2px 8px; border-radius:12px; margin-left:4px; font-family:monospace; line-height:1.2; display:inline-block !important; cursor:pointer;">${SCRIPT_VER}</span>
                        </div>
                        <div class="ikg-tab-group">
                          <div class="ikg-tab active" id="tab-cal"><span>🗓️</span><span>Calendar</span></div>
                          <div class="ikg-tab" id="tab-pto"><span>🏝️</span><span>PTO</span></div>
                          <div class="ikg-tab" id="tab-overtime"><span>👺</span><span>Overtime</span></div>
                          <div class="ikg-tab" id="tab-stats"><span>📈</span><span>Analytics</span></div>
                          <div class="ikg-tab" id="tab-audit"><span>🔍</span><span>Audit</span></div>
                          <div class="ikg-tab" id="tab-rules"><span>📜</span><span>Rules</span></div>
                          <div class="ikg-tab" id="tab-settings"><span>⚙️</span><span>Settings</span></div>
                          <div class="ikg-tab" id="tab-changelog"><span>📋</span><span>Changelog</span></div>
                      </div>
                      <div class="ikg-header-actions">
                          <div id="ikg-header-status" class="ikg-header-status">🤖 Autopilot engaging...</div>
                          <div id="ikg-close">&times;</div>
                      </div>
                  </header>

                    <div id="ikg-modal-body">
                        <div id="view-cal" class="ikg-view active">
                            <div id="ikg-calendar-pane">
                                <div class="ikg-cal-header">
                                    <button class="ikg-cal-nav" id="ikg-prev-month"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg></button>
                                    <div class="ikg-cal-title"><span id="ikg-cal-month-text">Loading...</span><button type="button" class="ikg-cal-today hidden" id="ikg-cal-today" title="Back to the current month">↩ Today</button><span id="ikg-cal-focus-chip"></span></div>
                                    <button class="ikg-cal-nav" id="ikg-next-month"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg></button>
                                </div>
                                <div class="ikg-grid-header"><div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div></div>
                                <div class="ikg-grid" id="ikg-cal-grid"></div>
                                <details class="ikg-legend">
                                    <summary>What the tags mean</summary>
                                    <div class="ikg-legend-body">
                                        <span><span class="ikg-pill ikg-pill--wfh">🏠 WFH</span> work from home</span>
                                        <span><span class="ikg-pill ikg-pill--fixed">📝 FIXED</span> forgot-punch request</span>
                                        <span><span class="ikg-pill ikg-pill--event">🎉 17:30</span> company event, clock out from</span>
                                        <span><span class="ikg-pill ikg-pill--pto">🤒 +1h</span> leave: 🏝️ annual 🤒 sick 👤 personal 👪 family ⏱️ comp 🎂 birthday 🌴 other</span>
                                        <span><span class="ikg-pill ikg-pill--pending">⏳ 🏝️ 8h</span> dashed = awaiting approval</span>
                                        <span><span class="ikg-reason-badge">OUT?</span> why a day is short (hover for what to do)</span>
                                        <span><span class="ikg-reason-badge">LATE</span> <span class="ikg-reason-badge">EARLY</span> in > 30m 59s after start · out &lt; 30m before end</span>
                                        <span><span class="ikg-legend-swatch" style="background:#EF4444"></span><span class="ikg-legend-swatch" style="background:#84CC16"></span><span class="ikg-legend-swatch" style="background:#10B981"></span> short · ok · surplus</span>
                                    </div>
                                </details>

                                <div class="modal-overlay" id="ikg-net-overlay"></div>
                                <div id="ikg-net-modal" class="ikg-popup-modal" role="dialog" aria-labelledby="nl-title">
                                    <div class="dm-title"><span id="nl-title">🧾 Net Balance</span><span id="nl-close" style="cursor:pointer; font-size:20px;" aria-label="Close">&times;</span></div>
                                    <div id="nl-body"></div>
                                </div>


                                <div class="day-modal-overlay"></div>
                                <div id="ikg-day-modal" class="ikg-popup-modal">
                                    <div class="dm-header">
                                        <div class="dm-header-left">
                                            <div class="dm-date-row">
                                                <span id="dm-date-label" class="dm-date-title">Date</span>
                                                <span id="dm-day-name" class="dm-day-name"></span>
                                                <span id="dm-override-badge" class="dm-override-badge"></span>
                                            </div>
                                            <div id="dm-pill-group" class="dm-pill-group"></div>
                                        </div>
                                        <button id="dm-close-btn" class="dm-close-btn" type="button" aria-label="Close">&times;</button>
                                    </div>
                                    <div id="dm-day-notes" class="dm-day-notes"></div>
                                    <div id="dm-day-overview" class="dm-overview-card"></div>

                                    <div class="dm-office">
                                        <span id="dm-office-status" role="status" aria-live="polite"></span>
                                        <button id="dm-refresh" type="button" aria-describedby="dm-office-status">Refresh this day</button>
                                    </div>
                                    <label id="dm-ignore-wrap" class="dm-ignore-card">
                                        <div class="dm-ignore-content">
                                            <span class="dm-ignore-title">Exclude from Net Balance</span>
                                            <span class="dm-ignore-sub">Omit this day from monthly stats</span>
                                        </div>
                                        <input type="checkbox" id="dm-ignore-toggle">
                                    </label>

                                    <details id="dm-override-details" class="dm-override-details">
                                        <summary>Manual time override</summary>
                                        <div class="dm-override-body">
                                            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                                                <span style="font-size:10px; font-weight:600; color:var(--text-muted); text-transform:uppercase;">Shift Times</span>
                                                <span id="dm-save-status" style="font-size:10px; color:var(--success); font-weight:700; opacity:0; transition:opacity 0.3s;">Saved ✓</span>
                                            </div>
                                            <div class="dm-override-grid">
                                                <div>
                                                    <label>Clock In</label>
                                                    <input type="time" step="1" id="dm-manual-in" class="set-input">
                                                </div>
                                                <div>
                                                    <label>Clock Out</label>
                                                    <input type="time" step="1" id="dm-manual-out" class="set-input">
                                                </div>
                                            </div>
                                            <div id="dm-calc-preview" class="dm-calc-preview"></div>
                                            <button id="dm-btn-remove-override" class="dm-btn-remove" type="button">
                                                🗑️ Remove Manual Override
                                            </button>
                                        </div>
                                    </details>
                                </div>
                            </div>

                            <div class="ikg-summary-pane">
                                <div id="ikg-active-shift-container"></div>

                                <div class="ikg-card">
                                    <div class="ikg-card-title" id="side-card-title">This Month</div>
                                    <div class="ikg-stat-row"><span>Effective Days</span><span class="ikg-stat-val" id="side-val-days">0</span></div>
                                    <div class="ikg-stat-row"><span>Actual Hours</span><span class="ikg-stat-val" id="side-val-actual">0h</span></div>
                                    <div class="ikg-stat-row"><span>Target Hours</span><span class="ikg-stat-val" id="side-val-target" style="color:var(--text-muted);">0h</span></div>
                                    <div class="ikg-stat-row ikg-net-row" id="ikg-net-row" role="button" tabindex="0" aria-label="Net Balance: show the day-by-day breakdown">
                                        <span class="ikg-net-label">Net Balance <span id="ikg-net-explain" class="ikg-net-explain" aria-hidden="true">🧾 Breakdown ›</span></span><span class="ikg-stat-val" id="side-val-net">--</span>
                                    </div>
                                </div>
                                ${applicationCardHtml()}
                            </div>
                        </div>

                        <div id="view-pto" class="ikg-view">
                            <div id="ikg-pto-pane" class="ikg-pto-pane"></div>
                        </div>

                        <div id="view-overtime" class="ikg-view">
                            <div id="ikg-ot-pane" class="ikg-ot-pane"></div>
                        </div>

                        <div id="view-stats" class="ikg-view">
                            <div id="ikg-chart-pane">
                                <div class="ikg-chart-header-row">
                                    <div class="ikg-chart-title">Working Hours</div>
                                    <div class="ikg-chart-controls">
                                        <div class="ikg-filter-group">
                                            <button class="ikg-filter-btn view-toggle active" data-view="CHART">📊 Chart</button>
                                            <button class="ikg-filter-btn view-toggle" data-view="GRID">🟩 Grid</button>
                                        </div>
                                        <select id="ikg-chart-bucket" class="ikg-filter-btn ikg-bucket-select" aria-label="Group bars by">
                                            <option value="auto">Auto</option>
                                            <option value="day">By day</option>
                                            <option value="week">By week</option>
                                            <option value="month">By month</option>
                                        </select>
                                        <div class="ikg-range-wrap">
                                            <div class="ikg-filter-group ikg-range-group">
                                                <button class="ikg-filter-btn stats-filter" data-range="7D" title="Past 7 working days">7 Days</button>
                                                <button class="ikg-filter-btn stats-filter active" data-range="30D">30D</button>
                                                <select id="ikg-stats-month" class="ikg-filter-btn stats-filter ikg-month-select" data-range="MONTH"></select>
                                                <button class="ikg-filter-btn stats-filter" data-range="1Y">1Y</button>
                                                <button class="ikg-filter-btn stats-filter" data-range="ALL">All Time</button>
                                                <button class="ikg-filter-btn stats-filter" data-range="CUSTOM">Custom</button>
                                            </div>
                                            <div id="stats-cal-container" class="ikg-cal-group" style="display:none;">
                                                🗓️
                                                <div class="ikg-cal-input-wrapper"><input type="text" id="stats-date-start" class="ikg-ov-dateinput" placeholder="Start Date" readonly><button id="stats-clear-start" class="ikg-cal-clear-btn">×</button></div>
                                                <span style="color:var(--text-muted); font-weight:bold;">→</span>
                                                <div class="ikg-cal-input-wrapper"><input type="text" id="stats-date-end" class="ikg-ov-dateinput" placeholder="End Date" readonly><button id="stats-clear-end" class="ikg-cal-clear-btn">×</button></div>
                                            </div>
                                        </div>
                                    </div>
                                </div> <div class="ikg-canvas-container"><canvas id="ikg-main-chart"></canvas></div>

                                <div id="ikg-heatmap-wrapper">
                                    <div class="hm-scroller" id="ikg-heatmap-scroller">
                                        <div class="hm-inner">
                                            <div class="hm-y-axis">
                                                <div></div><div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div>
                                            </div>
                                            <div class="hm-body">
                                                <div id="ikg-heatmap-months"></div>
                                                <div id="ikg-heatmap-grid"></div>
                                            </div>
                                        </div>
                                    </div>
                                    <div class="hm-empty" id="ikg-heatmap-empty" hidden></div>
                                    <div class="hm-footer">
                                        <div class="hm-legend" id="ikg-heatmap-legend"></div>
                                        <label class="hm-width" title="Narrower weeks fit more history on screen">↔ Week width
                                            <input type="range" id="ikg-hm-width" min="14" max="96" step="2">
                                        </label>
                                    </div>
                                </div>

                            </div>

                            <div class="ikg-summary-pane">
                                <div class="ikg-card">
                                    <div class="ikg-card-title">Shift Insights</div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="The mathematical average of all shifts.">Average Length</span><span class="ikg-stat-val" id="habit-val-hrs-mean">--</span></div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="The true middle value, ignoring extreme long/short days.">Typical Length</span><span class="ikg-stat-val" id="habit-val-hrs-med">--</span></div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="The shift length you hit most frequently.">Most Common</span><span class="ikg-stat-val" id="habit-val-hrs-mode">--</span></div>
                                    <div class="ikg-stat-row" style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border);">
                                        <span class="ikg-fast-tt" data-title="How much your shifts usually fluctuate from the average (Standard Deviation).">Typical Variation</span><span class="ikg-stat-val" id="habit-val-hrs-std">--</span>
                                    </div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="The difference between your longest and shortest shift.">Max Gap</span><span class="ikg-stat-val" id="habit-val-hrs-range">--</span></div>
                                </div>

                                <div class="ikg-card">
                                    <div class="ikg-card-title">Routine Patterns</div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="Your most representative clock-in time.">Typical Clock-In</span><span class="ikg-stat-val" id="habit-val-in-med">--:--</span></div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="Mathematical average clock-in time.">Average Clock-In</span><span class="ikg-stat-val" id="habit-val-in-mean">--:--</span></div>
                                    <div class="ikg-stat-row" style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border);">
                                        <span class="ikg-fast-tt" data-title="Your most representative clock-out time.">Typical Clock-Out</span><span class="ikg-stat-val" id="habit-val-out-med">--:--</span>
                                    </div>
                                    <div class="ikg-stat-row"><span class="ikg-fast-tt" data-title="Mathematical average clock-out time.">Average Clock-Out</span><span class="ikg-stat-val" id="habit-val-out-mean">--:--</span></div>
                                </div>

                                <div class="ikg-card" style="margin-top: auto;">
                                    <div class="ikg-card-title" id="stats-summary-title">Lifetime System Stats</div>
                                    <div class="ikg-stat-row"><span>Total Days</span><span class="ikg-stat-val" id="all-val-days">0</span></div>
                                    <div class="ikg-stat-row"><span>Actual Hours</span><span class="ikg-stat-val" id="all-val-hours">0h</span></div>
                                    <div class="ikg-stat-row"><span>Target Hours</span><span class="ikg-stat-val" id="all-val-target" style="color:var(--text-muted);">0h</span></div>
                                    <div class="ikg-stat-row"><span>First Day</span><span class="ikg-stat-val" id="all-val-first">--</span></div>
                                </div>
                            </div>
                        </div>

                        <div id="view-audit" class="ikg-view">
                            <div class="ikg-chart-header-row" style="margin-bottom:8px;">
                                <div style="font-size:24px; font-weight:700; color:var(--text-main);">Data Audit Logs</div>
                                <div style="position: relative; display:flex; flex-direction:column; align-items:flex-end;">
                                    <div class="ikg-filter-group">
                                        <button class="ikg-filter-btn audit-filter" data-range="7D">7 Working Days</button>
                                        <button class="ikg-filter-btn audit-filter active" data-range="30D">30D</button>
                                        <select id="ikg-audit-month" class="ikg-filter-btn audit-filter ikg-month-select" data-range="MONTH"></select>
                                        <button class="ikg-filter-btn audit-filter" data-range="ALL">All Time</button>
                                        <button class="ikg-filter-btn audit-filter" data-range="CUSTOM">Custom</button>
                                    </div>
                                    <div id="audit-cal-container" class="ikg-cal-group" style="display:none;">
                                        🗓️
                                        <div class="ikg-cal-input-wrapper"><input type="text" id="audit-date-start" class="ikg-ov-dateinput" placeholder="Start Date" readonly><button id="audit-clear-start" class="ikg-cal-clear-btn">×</button></div>
                                        <span style="color:var(--text-muted); font-weight:bold;">→</span>
                                        <div class="ikg-cal-input-wrapper"><input type="text" id="audit-date-end" class="ikg-ov-dateinput" placeholder="End Date" readonly><button id="audit-clear-end" class="ikg-cal-clear-btn">×</button></div>
                                    </div>
                                </div>
                            </div>
                            <div style="font-size:14px; color:var(--text-muted); margin-bottom:24px;">Complete transparency into how your Total Hours and Flex Time are calculated.</div>
                            <table class="audit-table">
                                <thead>
                                    <tr>
                                        <th>Date</th>
                                        <th>Clock-In</th>
                                        <th>Clock-Out</th>
                                        <th>Total Shift</th>
                                        <th>Flex (Vs 9.0h)</th>
                                    </tr>
                                </thead>
                                <tbody id="audit-table-body">
                                </tbody>
                            </table>
                        </div>

                        <div id="view-settings" class="ikg-view" style="padding: 32px 48px; overflow-y: auto; background: var(--bg-surface); justify-content: center; align-items: flex-start;">
                            <div class="set-container">

                                <div class="set-header-wrap">
                                    <div class="set-header">⚙️ Preferences & Customization</div>
                                    <div style="font-size:14px; color:var(--text-muted); margin-bottom: 8px;">Configure how Attendance Pro behaves. (Changes save automatically)</div>
                                </div>

                                <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; gap: 16px;">
                                    <div class="ikg-card-title">Sign-in autopilot</div>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-autopilot-attendance" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Attendance auto sign-in<br><small style="color:var(--text-muted); font-weight:400;">Clicks "Sign in with Google" and picks your @ikigai.team account when the session expires.</small></span>
                                    </label>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-autopilot-deel" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Deel auto sign-in<br><small style="color:var(--text-muted); font-weight:400;">Opens a background Deel tab to sign in for PTO sync. Off: log in to Deel yourself; PTO syncs once you do.</small></span>
                                    </label>
                                </div>

                                <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; gap: 16px;">
                                    <div class="ikg-card-title">General & Display</div>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-use-flex" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Auto-subtract banked Flex from Goal Out</span>
                                    </label>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-show-secs" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Show exact seconds (HH:MM:SS)</span>
                                    </label>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-include-wfh" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Calculate WFH hours into Work Totals & Flex<br><small style="color:var(--text-muted); font-weight:400;">Off: WFH days are left out of hours, target and balance, and never counted as missing.</small></span>
                                    </label>
                                    <label class="checkbox-label" style="margin-bottom: 8px;">
                                        <input type="checkbox" id="set-use-overrides" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span><b style="color:var(--warn);">Enable Override:</b> Force app to use my Manual Inputs</span>
                                    </label>
                                    <div class="set-group" style="margin-top: auto; margin-bottom: 0;">
                                        <label class="set-label">Monthly Shift Override</label>
                                        <select id="set-manual-shift" class="set-select" style="padding: 8px;">
                                            <option value="auto">🤖 Auto-Detect (1st Check-in)</option>
                                            <option value="09:00 ~ 18:00">09:00 ~ 18:00</option>
                                            <option value="09:30 ~ 18:30">09:30 ~ 18:30</option>
                                            <option value="10:00 ~ 19:00">10:00 ~ 19:00</option>
                                            <option value="13:00 ~ 22:00">13:00 ~ 22:00</option>
                                        </select>
                                    </div>
                                </div>

                                <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; gap: 16px;">
                                    <div class="ikg-card-title">Alarm Behavior</div>
                                    <label class="checkbox-label">
                                        <input type="checkbox" id="set-auto-alarm" style="width:16px; height:16px; accent-color: var(--primary);">
                                        <span>Auto-set background alarm for shifts</span>
                                    </label>
                                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
                                        <div class="set-group" style="margin-bottom:0;">
                                            <label class="set-label" style="font-size: 10px;">Triggers (- Before / + After)</label>
                                            <div class="set-row" style="gap: 4px;">
                                                <input type="text" id="set-triggers" class="set-input" placeholder="-15, 0, 5" style="padding: 8px;">
                                                <select id="set-trigger-unit" class="set-select" style="padding: 8px 4px; width: 55px; flex: none;">
                                                    <option value="m">Min</option>
                                                    <option value="s">Sec</option>
                                                </select>
                                            </div>
                                        </div>
                                        <div class="set-group" style="margin-bottom:0;">
                                            <label class="set-label" style="font-size: 10px;">Snooze Duration</label>
                                            <div class="set-row" style="gap: 4px;">
                                                <input type="number" id="set-snooze" class="set-input" min="1" style="padding: 8px;">
                                                <select id="set-snooze-unit" class="set-select" style="padding: 8px 4px; width: 55px; flex: none;">
                                                    <option value="m">Min</option>
                                                    <option value="s">Sec</option>
                                                </select>
                                            </div>
                                        </div>
                                    </div>
                                    <div class="set-group" style="margin-top: auto; margin-bottom: 0;">
                                        <label class="set-label">Test Alarm (Audio + Visual)</label>
                                        <div class="set-row">
                                            <input type="number" id="ikg-test-sec" class="set-input" value="5" min="1" max="60" style="width: 60px; padding: 8px;">
                                            <button id="ikg-btn-test-alarm" class="ikg-btn-outline" style="margin-top:0; flex: 1; padding: 8px;">🧪 Run Test</button>
                                        </div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; gap: 12px;">
                                    <div class="ikg-card-title" style="margin-bottom: 0;">Alarm Media</div>

                                    <div style="font-size:11px; color:var(--warn); padding:6px 8px; background:var(--warn-bg); border-radius:6px; border:1px solid var(--warn); line-height: 1.3;">
                                        💡 <b>Mac sleep blocks alarms.</b> Use GCal to push to phone.
                                    </div>

                                    <div style="display: flex; gap: 8px; align-items: center; margin-top: 4px;">
                                        <select id="set-sound" class="set-select" style="padding: 6px 8px; font-size: 12px; height: 32px;">
                                            <option value="pro_wendy">🎤 Wendy Wander - 我想和你一起 (Def)</option>
                                            <option value="pro_fkj">🎹 FKJ - Just Piano</option>
                                            <option value="pro_misch">🎸 Tom Misch</option>
                                            <option value="chime">🔔 Joyful Chime</option>
                                            <option value="gentle">🌅 Gentle Wake</option>
                                            <option value="beep">⏰ Classic Beep</option>
                                            <option value="custom">📁 Custom Audio</option>
                                        </select>
                                        <button id="ikg-btn-preview" class="ikg-btn-outline" style="margin: 0; padding: 6px 10px; font-size: 12px; height: 32px; flex-shrink: 0;">▶️ Play</button>
                                    </div>

                                    <div style="display: flex; gap: 8px; align-items: center; margin-top: 4px; padding: 0 4px;">
                                        <span style="font-size: 11px; color: var(--text-muted); font-weight: 600;">VOL</span>
                                        <input type="range" id="set-volume" min="0" max="1" step="0.05" value="0.8" style="flex: 1; accent-color: var(--primary); height: 4px; border-radius: 2px; cursor: pointer;">
                                        <span id="set-volume-val" style="font-size: 11px; color: var(--text-main); font-family: monospace; width: 32px; text-align: right;">80%</span>
                                    </div>

                                    <div id="set-upload-wrap" class="file-upload-wrapper" style="padding: 8px; margin: 0;">
                                        <label class="file-upload-label" for="set-file-input" style="padding: 4px 12px; font-size: 11px;">Upload MP3</label>
                                        <input type="file" id="set-file-input" accept="audio/*" style="display:none;">
                                        <div class="file-name" id="set-file-name" style="margin-top: 4px;">Max size: 15MB</div>
                                    </div>

                                    <hr style="border: 0; border-top: 1px dashed var(--border); margin: 4px 0;">

                                    <div style="display: flex; gap: 8px; align-items: center;">
                                        <img id="set-img-preview" src="https://attendance.iki-utl.cc/favicon.png" style="width: 32px; height: 32px; border-radius: 6px; object-fit: cover; border: 1px solid var(--border); background: var(--bg-base); flex-shrink: 0;">
                                        <select id="set-img-type" class="set-select" style="padding: 6px 8px; font-size: 12px; height: 32px;">
                                            <option value="default">Default GIF</option>
                                            <option value="custom">🖼️ Custom Img</option>
                                        </select>
                                        <div class="ikg-fast-tt no-dot" data-title="Pulse Animation Speed (0 to disable)" style="display: flex; align-items: center; gap: 4px; flex-shrink: 0;">
                                            <input type="number" id="set-pulse-speed" class="set-input" step="0.1" min="0" placeholder="Speed" style="padding: 6px; font-size: 12px; width: 50px; height: 32px; text-align: center;">
                                            <span style="font-size: 11px; color: var(--text-muted);">sec</span>
                                        </div>
                                    </div>
                                    <div id="set-img-upload-wrap" class="file-upload-wrapper" style="padding: 8px; margin: 0;">
                                        <label class="file-upload-label" for="set-img-input" style="padding: 4px 12px; font-size: 11px;">Upload Image/GIF</label>
                                        <input type="file" id="set-img-input" accept="image/*" style="display:none;">
                                        <div class="file-name" id="set-img-name" style="margin-top: 4px;">GIFs supported!</div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; gap: 12px;">
                                    <div class="ikg-card-title">Data Synchronization</div>

                                    <div class="set-group" style="margin-bottom: 8px;">
                                        <label class="set-label">Auto-Sync History</label>
                                        <select id="set-sync-days" class="set-select" style="padding: 8px;">
                                            <option value="7">Past 7 Working Days</option>
                                            <option value="14">Past 14 Working Days</option>
                                            <option value="30">Past 30 Working Days</option>
                                            <option value="60">Past 60 Working Days</option>
                                        </select>
                                    </div>

                                    <div style="font-size:11px; color:var(--text-muted); line-height:1.5;">
                                        Data syncs <b>automatically</b>. Use this button to force a manual hard-refresh.
                                    </div>
                                    <button class="ikg-sync-btn" id="ikg-btn-fetch" disabled style="margin-top: auto; padding: 10px;">Manual Sync Data</button>
                                </div>

                            </div>
                        </div>

                        <div id="view-rules" class="ikg-view" style="padding: 32px 48px; overflow-y: auto; background: var(--bg-surface);">
                            <div style="width: 100%; max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px;">

                                <div class="set-header-wrap">
                                    <div class="set-header">📜 Shift & Flex Rules</div>
                                </div>

                                <div class="ikg-card" id="ikg-special-days-card"></div>

                                <div class="ikg-card">
                                    <div class="ikg-card-title">1. Core Shifts</div>
                                    <div style="display: flex; gap: 12px; margin-top: 8px;">
                                        <div style="flex: 1; background: var(--bg-surface); padding: 12px; border-radius: 8px; border: 1px solid var(--border); text-align: center; font-family: monospace; font-size: 14px; font-weight: bold; color: var(--text-main);">09:00 ~ 18:00</div>
                                        <div style="flex: 1; background: var(--bg-surface); padding: 12px; border-radius: 8px; border: 1px solid var(--border); text-align: center; font-family: monospace; font-size: 14px; font-weight: bold; color: var(--text-main);">09:30 ~ 18:30</div>
                                        <div style="flex: 1; background: var(--bg-surface); padding: 12px; border-radius: 8px; border: 1px solid var(--border); text-align: center; font-family: monospace; font-size: 14px; font-weight: bold; color: var(--text-main);">10:00 ~ 19:00</div>
                                        <div style="flex: 1; background: var(--bg-surface); padding: 12px; border-radius: 8px; border: 1px solid var(--border); text-align: center; font-family: monospace; font-size: 14px; font-weight: bold; color: var(--text-main);">13:00 ~ 22:00</div>
                                    </div>
                                </div>

                                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 20px;">
                                    <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column;">
                                        <div class="ikg-card-title" style="color: var(--success);">2. 🟢 Earning Flex Time</div>
                                        <div style="font-size: 13px; color: var(--text-main); line-height: 1.6;">
                                            Any time worked over 9 hours automatically banks as Flex.<br><br>
                                            <b>Early In:</b> In at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">08:45</code>, out at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">18:00</code> 👉 Bank <b>15m</b>.<br>
                                            <b>Late Out:</b> In at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">09:00</code>, out at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">18:30</code> 👉 Bank <b>30m</b>.<br>
                                            <div style="font-size: 11px; color: var(--text-muted); margin-top: 6px; border-top: 1px dashed var(--border); padding-top: 6px;">* Official approved Overtime (OT) is calculated separately.</div>
                                        </div>
                                    </div>

                                    <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column;">
                                        <div class="ikg-card-title" style="color: var(--warn);">3. 🟠 Late Arrival (30m 59s Grace)</div>
                                        <div style="font-size: 13px; color: var(--text-main); line-height: 1.6;">
                                            Up to <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">30m 59s</code> late keeps your earlier shift (e.g. arrive at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">09:30:59</code> on a 09:00 shift and you are <b>not</b> marked LATE).<br><br>
                                            Locked to <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">09:00</code> but in at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">09:30:59</code>?<br>
                                            <b>A:</b> Use Flex (burns 30m 59s) and leave at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">18:00:00</code> (neither late nor early; leaves 1s from 31m buffer).<br>
                                            <b>B:</b> Work full 9h and leave at <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">18:30:59</code>.
                                        </div>
                                    </div>
                                </div>

                                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 20px;">
                                    <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column;">
                                        <div class="ikg-card-title" style="color: var(--text-muted);">4. 🔒 Monthly Shift Detection</div>
                                        <div style="font-size: 13px; color: var(--text-main); line-height: 1.6;">
                                            Your <b>most frequent check-in</b> determines your core shift for the month.<br><br>
                                            Exceptions like morning sick leave won't break the auto-detection.
                                        </div>
                                    </div>

                                    <div class="ikg-card" style="margin: 0; display: flex; flex-direction: column; background: rgba(239, 68, 68, 0.05); border-color: rgba(239, 68, 68, 0.3);">
                                        <div class="ikg-card-title" style="color: var(--danger);">5. ⛔ Checkout Blackouts</div>
                                        <div style="font-size: 13px; color: var(--text-main); line-height: 1.6;">
                                            <b>Cannot</b> clock out during earlier shift window.<br><br>
                                            Locked to <code style="font-family: monospace; background: rgba(0,0,0,0.2); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border);">09:30</code>? Checkout at <code style="font-family: monospace; font-size: 13px; color: var(--danger); background: rgba(239, 68, 68, 0.15); padding: 2px 6px; border-radius: 4px; border: 1px solid rgba(239, 68, 68, 0.3);">18:00:00 ~ 18:29:59</code> is forbidden.
                                        </div>
                                    </div>
                                </div>

                            </div>
                        </div>

                        <div id="view-changelog" class="ikg-view" style="padding: 32px 48px; overflow-y: auto; background: var(--bg-surface);">
                            <div style="width: 100%; max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 24px;">
                                <div class="set-header-wrap" style="border-bottom: 1px solid var(--border); padding-bottom: 16px;">
                                    <div class="set-header" style="display:flex; align-items:center; gap:12px; margin-bottom:4px;">
                                        <span>📋 Releases &amp; Changelog</span>
                                    </div>
                                    <div style="font-size:13px; color:var(--text-muted);">Release notes, punctuality rules, and feature updates for IKG Attendance Pro.</div>
                                </div>

                                <div class="ikg-card" style="border-left: 4px solid var(--pto); padding: 24px; display: flex; flex-direction: column; gap: 16px;">
                                    <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px;">
                                        <div>
                                            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                                <span style="font-family: monospace; font-weight: 800; font-size: 18px; color: var(--text-main); background: var(--bg-elevated); padding: 2px 10px; border-radius: 6px; border: 1px solid var(--border);">${SCRIPT_VER}</span>
                                                <span style="font-size: 10px; font-weight: 700; color: #fff; background: var(--success); padding: 3px 8px; border-radius: 12px; letter-spacing: 0.5px;">LATEST</span>
                                            </div>
                                            <h3 style="margin: 0; font-size: 16px; font-weight: 700; color: var(--text-main);">Accurate PTO Carryover Allowance &amp; Rollover Summary Sync</h3>
                                        </div>
                                        <div style="font-size: 12px; color: var(--text-muted); font-family: monospace;">Current Release</div>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 16px; font-size: 13px; line-height: 1.6; color: var(--text-main);">
                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--pto); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🏝️ PTO Carryover &amp; Allowance Math</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Full Allowance Calculation:</b> Uses Deel's true total <code>allowance</code> (or sums <code>totalEntitlements + rollovers + balanceAdjusted</code>) so progress bars and usage text reflect carried-over leave instead of annual base accrual alone.</li>
                                                <li><b>Carryover Summary Sync:</b> Automatically fetches Deel's <code>carryover-summary</code> endpoint for policies with rollovers to track exact carryover totals, used days, remaining balance, and expiration dates.</li>
                                                <li><b>Rollovers Without Expiration Date:</b> Preserves carryover balances for manual rollover adjustments where <code>expirationDate</code> is <code>null</code>, instead of dropping them or misattributing the period end date as carryover expiry.</li>
                                            </ul>
                                        </div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="border-left: 4px solid var(--border); padding: 24px; display: flex; flex-direction: column; gap: 16px;">
                                    <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px;">
                                        <div>
                                            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                                <span style="font-family: monospace; font-weight: 800; font-size: 18px; color: var(--text-muted); background: var(--bg-elevated); padding: 2px 10px; border-radius: 6px; border: 1px solid var(--border);">v7.153</span>
                                            </div>
                                            <h3 style="margin: 0; font-size: 16px; font-weight: 700; color: var(--text-main);">Descriptive Calendar Tooltips &amp; Clean Description Hover for PTO &amp; Overtime</h3>
                                        </div>
                                        <div style="font-size: 12px; color: var(--text-muted); font-family: monospace;">Previous Release</div>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 16px; font-size: 13px; line-height: 1.6; color: var(--text-main);">
                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--ot); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">👺 Descriptive Calendar Tooltips</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Rich Calendar Overtime Details:</b> Because day cells cannot show full details, hovering a pill opens a structured descriptive card with status, date, approvers, and description.</li>
                                                <li><b>Safe Grid Boundaries:</b> Pill tooltips open downward by default (preventing month title collisions in rows 1–3), upward in bottom rows, and anchor cleanly on screen edges.</li>
                                                <li><b>PR URL Beautification:</b> Automatically formats lengthy GitHub PR URLs cleanly as <code>#1958</code>.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--pto); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🏝️ Streamlined PTO &amp; Overtime Tabs</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Truncation-Only Hover:</b> Hover popup only triggers when description text is actually truncated with an ellipsis. If everything is visible, no popup is shown.</li>
                                                <li><b>Description-Only Popup:</b> Card hover shows purely the full description text without redundant headers or section dividers, keeping the view clean.</li>
                                            </ul>
                                        </div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="border-left: 4px solid var(--border); padding: 24px; display: flex; flex-direction: column; gap: 16px;">
                                    <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px;">
                                        <div>
                                            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                                <span style="font-family: monospace; font-weight: 800; font-size: 18px; color: var(--text-muted); background: var(--bg-elevated); padding: 2px 10px; border-radius: 6px; border: 1px solid var(--border);">v7.149</span>
                                            </div>
                                            <h3 style="margin: 0; font-size: 16px; font-weight: 700; color: var(--text-main);">Precision Partial PTO Disambiguation &amp; Net Balance Fix</h3>
                                        </div>
                                        <div style="font-size: 12px; color: var(--text-muted); font-family: monospace;">Previous Release</div>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 16px; font-size: 13px; line-height: 1.6; color: var(--text-main);">
                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--pto); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🏝️ Precision PTO Window Selection</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Ground-Truth Duration Matching:</b> When leave requests mention working shifts or handover notes alongside leave times, candidate windows are cross-referenced directly with Deel's deducted hours (<code>ptoHrs</code>), selecting the exact leave window with zero information loss.</li>
                                                <li><b>Full-Shift Exclusion:</b> Windows that cover the full 9-hour shift are excluded on partial leave days (&lt; 8h), preventing shift descriptions from overriding the actual leave span.</li>
                                                <li><b>Multi-Window Preservation:</b> Supports multi-window leave requests (e.g. split appointments) by matching candidate sets whose duration matches Deel's total.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--success); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🛡️ Multi-Tier Calculation Guards</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Partial PTO Containment:</b> A partial leave day can never be escalated to full-day mode, preventing phantom target zeroing and erroneous flex inflation.</li>
                                                <li><b>Strict Credit Clamping:</b> PTO credit on partial leave days is strictly bounded by the actual Deel deduction amount, ensuring accurate monthly net balances.</li>
                                            </ul>
                                        </div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="border-left: 4px solid var(--border); padding: 24px; display: flex; flex-direction: column; gap: 16px;">
                                    <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px;">
                                        <div>
                                            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                                <span style="font-family: monospace; font-weight: 800; font-size: 18px; color: var(--text-muted); background: var(--bg-elevated); padding: 2px 10px; border-radius: 6px; border: 1px solid var(--border);">v7.148</span>
                                            </div>
                                            <h3 style="margin: 0; font-size: 16px; font-weight: 700; color: var(--text-main);">Deel Overtime (OT) Tab, Real-Time Approvals Sync &amp; Calendar Integration</h3>
                                        </div>
                                        <div style="font-size: 12px; color: var(--text-muted); font-family: monospace;">Previous Release</div>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 16px; font-size: 13px; line-height: 1.6; color: var(--text-main);">
                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--ot); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">👺 Dedicated Overtime (OT) View</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Native Overtime Tab:</b> Added <code>👺 Overtime</code> tab with Summary KPI metrics (total approved hours, pending approval count, rejected count) and detailed request cards.</li>
                                                <li><b>Approval Tracking:</b> Visual approval status chips (<code>APPROVED</code>, <code>PENDING</code>, <code>REJECTED</code>), reviewer name avatars, submission date, and original notes/reasons.</li>
                                                <li><b>Instant Snapshot Fallback:</b> Instant load from localStorage snapshot on boot, preventing blank screens while network sync is in flight.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">⚡ Robust Deel Overtime Synchronization</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Deel Approval Requests Feed:</b> Synced directly with <code>/deelapi/approvals/requests/requester</code> and detailed request endpoints using parallel request pooling.</li>
                                                <li><b>Reliable Concurrency:</b> Hardened worker pooling with strict timeouts and zero infinite loops.</li>
                                                <li><b>Real-Time Cache:</b> Persistent storage with versioned cache isolation and background auto-refresh on page loads.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--success); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">📅 Calendar Cell Overtime Badges</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Inline Cell Pill:</b> Days with approved or pending overtime display a compact <code>👺 +Xh OT</code> pill in the calendar grid.</li>
                                                <li><b>Responsive Pill Wrap:</b> Spaced pill row with <code>flex-wrap: wrap</code> guarantees date numbers are never clipped or crowded when WFH, PTO, and Overtime coincide on the same day.</li>
                                            </ul>
                                        </div>
                                    </div>
                                </div>

                                <div class="ikg-card" style="border-left: 4px solid var(--border); padding: 24px; display: flex; flex-direction: column; gap: 16px;">
                                    <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 14px;">
                                        <div>
                                            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                                                <span style="font-family: monospace; font-weight: 800; font-size: 18px; color: var(--text-muted); background: var(--bg-elevated); padding: 2px 10px; border-radius: 6px; border: 1px solid var(--border);">v7.146</span>
                                            </div>
                                            <h3 style="margin: 0; font-size: 16px; font-weight: 700; color: var(--text-main);">Day Modal Redesign, Smart Override Cleaning, and Punctuality Refinements</h3>
                                        </div>
                                        <div style="font-size: 12px; color: var(--text-muted); font-family: monospace;">Previous Release</div>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 16px; font-size: 13px; line-height: 1.6; color: var(--text-main);">
                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--success); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🗓️ Day Modal Redesign &amp; Smart Override Cleaning</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Minimal Unified Popover:</b> Replaced nested dark boxes with a clean, borderless surface, integrated circular close button, and prominent Clock In / Clock Out punch pods with tabular numerals.</li>
                                                <li><b>Concise Event Banners:</b> Simplified company event cards into clean 1–2 line accent strips, completely removing duplicate rule text.</li>
                                                <li><b>Smart Dirty-Checking &amp; Auto-Clean:</b> Toggling "Exclude from Net Balance" on and off will never leave behind an unwanted <code>OVR</code> badge. Values matching original punches are never treated as overrides, and legacy pseudo-overrides are purged automatically.</li>
                                                <li><b>De-emphasized Legacy Override:</b> Manual punch editing is tucked into a clean collapsed drawer at the bottom, auto-expanded only when an active override exists.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">⏱️ Punctuality &amp; Working Rules</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Late Arrival Grace (30m 59s):</b> Punching in up to <code>30m 59s</code> after shift start (e.g. <code>09:30:59</code> on a <code>09:00</code> shift) is strictly on time and will <b>not</b> trigger a <code>LATE</code> penalty badge. Punching in at <code>09:31:00</code> or later is strictly marked <code>LATE</code>.</li>
                                                <li><b>Early Checkout Grace (30m 00s):</b> Punching out at <code>18:30:00</code> (on a <code>19:00</code> shift) is strictly on time and will <b>not</b> trigger an <code>EARLY</code> badge. Only clocking out strictly before <code>18:30:00</code> (e.g. <code>18:29:59</code>) is marked <code>EARLY</code>.</li>
                                                <li><b>Flex Buffer Burn Expansion:</b> The flex burn cap is updated to <b>31 minutes</b>. If you arrive at <code>09:30:59</code> with ≥ 31 min flex balance and apply flex, it burns <code>30m 59s</code> to set Goal Out to <code>18:00:00</code> (neither late nor early), leaving exactly <b>1 second</b> in your flex buffer.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--pto); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">📋 Changelog Navigation</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Dedicated Tab:</b> Added permanent <code>📋 Changelog</code> tab in the header navigation bar to track feature updates and rule changes.</li>
                                                <li><b>One-Click Badge Access:</b> Click the <code>${SCRIPT_VER}</code> badge in the top-left header to jump directly to this view anytime.</li>
                                            </ul>
                                        </div>

                                        <div>
                                            <div style="font-size: 12px; font-weight: 700; color: var(--warn); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px;">🎨 Calendar UI / UX Modernization</div>
                                            <ul style="margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px;">
                                                <li><b>Permanent Sync Pill Protection:</b> Ensured zero horizontal truncation of the sync status pill across all viewport sizes.</li>
                                                <li><b>Instant "Today" Recognition:</b> Prominent accent frame, surface tint, and a dedicated <code>TODAY</code> pill in the active date cell.</li>
                                                <li><b>Hero Goal-Out Stat:</b> Prominent checkout target display answering "when can I clock out?" at a glance with large high-contrast typography.</li>
                                                <li><b>Calendar Grid Polish:</b> High-contrast solid pills, dark punch container, and 100% data fidelity preserved.</li>
                                            </ul>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                    </div>
                </div>
                <div class="modal-overlay"></div>
            `;
        document.body.appendChild(backdrop);

        // 🎯 DOM TELEMETRY VERIFICATION
      const badgeEl = document.getElementById("ikg-ver-badge");
      if (badgeEl) {
        IkgLog.info(`✅ Version badge successfully rendered into DOM with text: "${badgeEl.innerText}"`);
      } else {
        IkgLog.error("❌ Version badge element (#ikg-ver-badge) failed to inject into DOM.");
      }

        // Instantiate Custom Calendars
        statsCalInstance = new IkgDualCal(
          "stats-cal-container",
          "stats-date-start",
          "stats-date-end",
          "stats-clear-start",
          "stats-clear-end",
          () => {
            saveStatsState();
            renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          },
        );
        statsCalInstance.rangeStart = statsRangeStart;
        statsCalInstance.rangeEnd = statsRangeEnd;
        if (statsRangeStart) {
          document.getElementById("stats-date-start").value =
            formatDateForInput(statsRangeStart);
          document.getElementById("stats-clear-start").style.display = "block";
        }
        if (statsRangeEnd) {
          document.getElementById("stats-date-end").value =
            formatDateForInput(statsRangeEnd);
          document.getElementById("stats-clear-end").style.display = "block";
        }

        auditCalInstance = new IkgDualCal(
          "audit-cal-container",
          "audit-date-start",
          "audit-date-end",
          "audit-clear-start",
          "audit-clear-end",
          () => {
            saveAuditState();
            renderAudit(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          },
        );
        auditCalInstance.rangeStart = auditRangeStart;
        auditCalInstance.rangeEnd = auditRangeEnd;
        if (auditRangeStart) {
          document.getElementById("audit-date-start").value =
            formatDateForInput(auditRangeStart);
          document.getElementById("audit-clear-start").style.display = "block";
        }
        if (auditRangeEnd) {
          document.getElementById("audit-date-end").value =
            formatDateForInput(auditRangeEnd);
          document.getElementById("audit-clear-end").style.display = "block";
        }

        setTimeout(() => {
          backdrop.classList.add("open");
          openAlarmSoundPrompt();
        }, 10);

        fab.addEventListener("click", () => {
          IkgLog.debug("Modal opened.");
          backdrop.classList.add("open");
          openAlarmSoundPrompt();
          renderCalendar();
          syncSpecialDays().then((changed) => changed && renderCalendar());
        });
        document.getElementById("ikg-close").addEventListener("click", () => {
          IkgLog.debug("Modal closed.");
          backdrop.classList.remove("open");
          const preview = document.getElementById("snd-preview");
          if (preview?.getAttribute("aria-pressed") === "true") preview.click();
        });

        backdrop.addEventListener(
          "click",
          (e) => {
            if (e.target === backdrop) backdrop.classList.remove("open");
          },
          true,
        );

        const switchTab = (tabId, viewId) => {
          document
            .querySelectorAll(".ikg-tab")
            .forEach((t) => t.classList.remove("active"));
          document
            .querySelectorAll(".ikg-view")
            .forEach((v) => v.classList.remove("active"));
          document.getElementById(tabId).classList.add("active");
          document.getElementById(viewId).classList.add("active");
        };

        document.getElementById("tab-cal").addEventListener("click", () => {
          switchTab("tab-cal", "view-cal");
          activeTab = "cal";
        });
        document.getElementById("tab-pto").addEventListener("click", () => {
          switchTab("tab-pto", "view-pto");
          activeTab = "pto";
          renderPtoTab();
        });
        bindPtoPaneEvents({
          onJump: (item) => {
            focusPtoItem(item);
            switchTab("tab-cal", "view-cal");
            activeTab = "cal";
            smartMonthNavigate();
          },
          onBack: () => document.getElementById("tab-pto").click(),
        });
        document.getElementById("tab-overtime")?.addEventListener("click", () => {
          switchTab("tab-overtime", "view-overtime");
          activeTab = "overtime";
          renderOvertimeTab();
        });
        bindOvertimePaneEvents({
          onJump: (item) => {
            focusOtItem(item);
            switchTab("tab-cal", "view-cal");
            activeTab = "cal";
            smartMonthNavigate();
          },
          onBack: () => document.getElementById("tab-overtime")?.click(),
        });

        // 🎯 DYNAMIC TRUNCATION TOOLTIP: Show hover info ONLY when text is truncated (PTO & Overtime tabs)
        document.addEventListener("mouseover", (e) => {
          const item = e.target.closest(".ikg-pto-item, .ikg-ot-item");
          if (!item) return;
          const descEl = item.querySelector(".ikg-pto-item-desc, .ikg-ot-item-desc");
          const stepperEl = item.querySelector(".ikg-ot-item-stepper");
          const isDescTruncated = descEl && (descEl.scrollWidth > descEl.clientWidth + 1);
          const isStepperTruncated = stepperEl && (stepperEl.scrollWidth > stepperEl.clientWidth + 1);
          if (isDescTruncated || isStepperTruncated) {
            if (item.dataset.fullTitle && item.getAttribute("data-title") !== item.dataset.fullTitle) {
              item.setAttribute("data-title", item.dataset.fullTitle);
              item.classList.add("ikg-fast-tt", "no-dot");
            }
          } else {
            item.removeAttribute("data-title");
            item.classList.remove("ikg-fast-tt");
          }
        });
        document.addEventListener("mouseout", (e) => {
          const item = e.target.closest(".ikg-pto-item, .ikg-ot-item");
          if (!item || item.contains(e.relatedTarget)) return;
          item.removeAttribute("data-title");
          item.classList.remove("ikg-fast-tt");
        });
        document.getElementById("tab-stats").addEventListener("click", () => {
          switchTab("tab-stats", "view-stats");
          activeTab = "stats";
          renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
        });
        document.getElementById("tab-audit").addEventListener("click", () => {
          switchTab("tab-audit", "view-audit");
          activeTab = "audit";
          renderAudit(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
        });
        document.getElementById("tab-rules").addEventListener("click", () => {
          switchTab("tab-rules", "view-rules");
          activeTab = "rules";
          renderSpecialDaysCard();
        });
        document.getElementById("tab-settings").addEventListener("click", () => {
          switchTab("tab-settings", "view-settings");
          activeTab = "settings";
          renderSettings();
        });
        document.getElementById("tab-changelog")?.addEventListener("click", () => {
          switchTab("tab-changelog", "view-changelog");
          activeTab = "changelog";
        });
        document.getElementById("ikg-ver-badge")?.addEventListener("click", () => {
          document.getElementById("tab-changelog")?.click();
        });

        const saveStatsState = () => {
          localStorage.setItem(
            STATS_STATE_KEY,
            JSON.stringify({
              range: currentStatsRange,
              month: currentStatsMonth,
              start: statsCalInstance ? statsCalInstance.rangeStart : null,
              end: statsCalInstance ? statsCalInstance.rangeEnd : null,
            }),
          );
        };
        const saveAuditState = () => {
          localStorage.setItem(
            AUDIT_STATE_KEY,
            JSON.stringify({
              range: currentAuditRange,
              month: currentAuditMonth,
              start: auditCalInstance ? auditCalInstance.rangeStart : null,
              end: auditCalInstance ? auditCalInstance.rangeEnd : null,
            }),
          );
        };

        document.querySelectorAll(".stats-filter").forEach((btn) => {
          btn.classList.remove("active");
          if (btn.dataset.range === currentStatsRange) btn.classList.add("active");
        });
        document.getElementById("stats-cal-container").style.display =
          currentStatsRange === "CUSTOM" ? "flex" : "none";

        document.querySelectorAll(".audit-filter").forEach((btn) => {
          btn.classList.remove("active");
          if (btn.dataset.range === currentAuditRange) btn.classList.add("active");
        });
        document.getElementById("audit-cal-container").style.display =
          currentAuditRange === "CUSTOM" ? "flex" : "none";

        const savedAgg = localStorage.getItem(AGG_CACHE_KEY);
        if (savedAgg) {
          try {
            const parsed = JSON.parse(savedAgg);
            globalTotalDays = parsed.globalTotalDays || 0;
            globalTotalHours = parsed.globalTotalHours || 0;
            globalFirstDate = parsed.globalFirstDate || "--";
            document.getElementById("all-val-days").innerText = globalTotalDays;
            document.getElementById("all-val-hours").innerText = formatDurFromDec(
              globalTotalHours,
              false,
            );
            document.getElementById("all-val-first").innerText = globalFirstDate;
          } catch (e) {
            IkgLog.error("Failed to parse aggregate cache", e);
          }
        }

        renderCalendar();
        renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
        renderAudit(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
        renderSettings();

        // --- FILTER BUTTON LISTENERS ---
        document.querySelectorAll(".stats-filter").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            if (e.target.tagName === "SELECT" && currentStatsRange === "MONTH")
              return;
            document
              .querySelectorAll(".stats-filter")
              .forEach((b) => b.classList.remove("active"));
            e.target.classList.add("active");
            currentStatsRange = e.target.getAttribute("data-range");

            document.getElementById("stats-cal-container").style.display =
              currentStatsRange === "CUSTOM" ? "flex" : "none";
            saveStatsState();
            IkgLog.info(`Stats range changed: ${currentStatsRange}`);
            renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          });
        });

        document
          .getElementById("ikg-stats-month")
          .addEventListener("change", (e) => {
            document
              .querySelectorAll(".stats-filter")
              .forEach((b) => b.classList.remove("active"));
            e.target.classList.add("active");
            currentStatsRange = "MONTH";
            currentStatsMonth = e.target.value;
            saveStatsState();
            IkgLog.info(`Stats month changed: ${currentStatsMonth}`);
            renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          });

        document.querySelectorAll(".audit-filter").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            if (e.target.tagName === "SELECT" && currentAuditRange === "MONTH")
              return;
            document
              .querySelectorAll(".audit-filter")
              .forEach((b) => b.classList.remove("active"));
            e.target.classList.add("active");
            currentAuditRange = e.target.getAttribute("data-range");

            document.getElementById("audit-cal-container").style.display =
              currentAuditRange === "CUSTOM" ? "flex" : "none";
            saveAuditState();
            IkgLog.info(`Audit range changed: ${currentAuditRange}`);
            renderAudit(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          });
        });

        document
          .getElementById("ikg-audit-month")
          .addEventListener("change", (e) => {
            document
              .querySelectorAll(".audit-filter")
              .forEach((b) => b.classList.remove("active"));
            e.target.classList.add("active");
            currentAuditRange = "MONTH";
            currentAuditMonth = e.target.value;
            saveAuditState();
            IkgLog.info(`Audit month changed: ${currentAuditMonth}`);
            renderAudit(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          });

        let analyticsResizeTimer = null;
        window.addEventListener("resize", () => {
          clearTimeout(analyticsResizeTimer);
          analyticsResizeTimer = setTimeout(() => {
            if (activeTab === "stats") renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          }, 150);
        });

        document.getElementById("ikg-chart-bucket")?.addEventListener("change", (e) => {
          try {
            localStorage.setItem(CHART_BUCKET_KEY, e.target.value);
          } catch {}
          renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
        });

        const widthSlider = document.getElementById("ikg-hm-width");
        if (widthSlider) {
          widthSlider.value = String(readHeatmapWidth());
          widthSlider.addEventListener("input", () => {
            try {
              localStorage.setItem(HEATMAP_WIDTH_KEY, widthSlider.value);
            } catch {}
            applyHeatmapWidth();
          });
        }

        document.getElementById("ikg-heatmap-empty")?.addEventListener("click", (e) => {
          if (e.target.closest("[data-hm-show-all]")) document.querySelector('.stats-filter[data-range="ALL"]')?.click();
        });

        const smartMonthNavigate = () => {
          renderCalendar();
          let localCache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
          const viewPrefix = `${currentViewYear}-${String(currentViewMonth).padStart(2, "0")}`;
          const daysInViewMonth = new Date(
            currentViewYear,
            currentViewMonth,
            0,
          ).getDate();
          const todayStr = toYMD(new Date());
          const oldestSyncableStr = toYMD(new Date(Date.now() - ATTENDANCE_API_WINDOW_DAYS * 86400000));

          for (let i = 1; i <= daysInViewMonth; i++) {
            const dateStr = `${viewPrefix}-${String(i).padStart(2, "0")}`;
            if (dateStr <= todayStr && dateStr >= oldestSyncableStr && localCache[dateStr] === undefined) {
              IkgLog.info(
                `Uncached day detected (${dateStr}). Auto-triggering background sync.`,
              );
              const syncBtn = document.getElementById("ikg-btn-fetch");
              if (!syncBtn.disabled) syncBtn.click();
              break;
            }
          }
        };

        document.getElementById("ikg-prev-month").addEventListener("click", () => {
          currentViewMonth--;
          if (currentViewMonth === 0) {
            currentViewMonth = 12;
            currentViewYear--;
          }
          smartMonthNavigate();
        });
        document.getElementById("ikg-cal-today").addEventListener("click", () => {
          const now = new Date();
          currentViewYear = now.getFullYear();
          currentViewMonth = now.getMonth() + 1;
          smartMonthNavigate();
        });
        document.getElementById("ikg-next-month").addEventListener("click", () => {
          currentViewMonth++;
          if (currentViewMonth === 13) {
            currentViewMonth = 1;
            currentViewYear++;
          }
          smartMonthNavigate();
        });

        const heatmapGridEl = document.getElementById("ikg-heatmap-grid");
        if (heatmapGridEl) {
          heatmapGridEl.addEventListener("click", (e) => {
            const heatSq = e.target.closest(".ikg-heat-sq");
            if (heatSq) {
              const jumpStr = heatSq.getAttribute("data-jump");
              if (jumpStr) {
                const targetDate = new Date(jumpStr);
                currentViewYear = targetDate.getFullYear();
                currentViewMonth = targetDate.getMonth() + 1;

                const calTabBtn = document.getElementById("tab-cal");
                if (calTabBtn) calTabBtn.click();
                renderCalendar();
              }
            }
          });

          let gridTooltip = document.getElementById("ikg-grid-tooltip");

          heatmapGridEl.addEventListener("mousemove", (e) => {
            const sq = e.target.closest(".ikg-heat-sq");
            if (sq) {
              const dStr = sq.getAttribute("data-jump");
              if (!dStr) {
                if (gridTooltip) gridTooltip.style.opacity = "0";
                return;
              }

              const snapshot = IKG_DataStore.buildSnapshot();
              const evalDay = evaluateDay(IKG_DataStore.getDayContext(dStr, snapshot));

              if (evalDay.status === "none") {
                if (gridTooltip) gridTooltip.style.opacity = "0";
                return;
              }

              const cleanPtoLabel = evalDay.ptoType ? evalDay.ptoType.split(" - ")[0] : "PTO";
              const dObj = new Date(dStr);
              const monthNames = [
                "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
                "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
              ];
              const formattedDateLabel = `${monthNames[dObj.getMonth()]} ${dObj.getDate()}`;

              let text = `<div style="color:var(--text-muted); font-size:11px; margin-bottom:8px; font-weight:700; letter-spacing:0.05em; text-transform:uppercase;">${formattedDateLabel}</div>`;

              const totalHrs = evalDay.effectiveHrs;
              const totalColor = goalColor(evalDay.isGoalMet);

              text += `<div style="display: grid; grid-template-columns: 20px 1fr; gap: 4px 8px; align-items: center; font-size: 13px;">`;

              if (evalDay.actualHrs > 0) {
                text += `
                    <div style="text-align:center; font-size:14px;" title="Worked">⏱️</div>
                    <div style="color:var(--text-main);"><b>${evalDay.actualHrs.toFixed(2)}h</b></div>
                `;
              }
              if (evalDay.ptoHrs > 0 && !evalDay.isFullPTO) {
                text += `
                    <div style="text-align:center; font-size:14px;" title="PTO">🏝️</div>
                    <div style="color:var(--pto);"><b>${evalDay.ptoHrs.toFixed(2)}h</b> <span style="font-size:10px; opacity:0.75;">(${cleanPtoLabel})</span></div>
                `;
              }
              if (evalDay.ptoHrs > 0) text += ptoDetailHtml(evalDay);

              if (totalHrs > 0 && !evalDay.isIgnored) {
                text += `<div style="grid-column: 1 / -1; margin: 4px 0; border-top: 1px dashed var(--border);"></div>`;
                text += `
                    <div style="text-align:center; font-size:14px;" title="Total">📊</div>
                    <div style="color:${totalColor}; font-weight:700;">${totalHrs.toFixed(2)}h</div>
                `;
              } else if (evalDay.isFullPTO) {
                text += `<div style="grid-column: 1 / -1; color:var(--pto); font-weight:700; margin-top:4px;">🏝️ Full Day PTO</div>`;
              } else if (evalDay.status === "pending") {
                text += `<div style="grid-column: 1 / -1; color:var(--warn); font-weight: 600; margin-top:4px;">⌛ Pending</div>`;
              } else if (evalDay.isIgnored) {
                text += `<div style="grid-column: 1 / -1; color:var(--text-muted); font-weight: 600; margin-top:4px;">⚠️ Ignored Day</div>`;
              }

              text += `</div>`;

              if (evalDay.isSpoofed) {
                text += `<div style="color:var(--warn); font-size:10px; margin-top:8px; font-weight:600;">⚠️ Manual Override Active</div>`;
              }

              if (!gridTooltip) {
                gridTooltip = document.createElement("div");
                gridTooltip.id = "ikg-grid-tooltip";
                gridTooltip.style.cssText =
                  "position:absolute; background:var(--bg-elevated); color:var(--text-main); padding:10px 14px; border-radius:8px; font-size:12px; font-weight:500; border:1px solid var(--border); box-shadow:0 12px 28px rgba(0,0,0,0.6); pointer-events:none; opacity:0; transition:opacity 0.1s; z-index:100; white-space:nowrap; line-height:1.5; font-family:var(--font-family);";
                document.getElementById("ikg-chart-pane").appendChild(gridTooltip);
              }

              const paneRect = document
                .getElementById("ikg-chart-pane")
                .getBoundingClientRect();
              gridTooltip.innerHTML = text;
              gridTooltip.style.left = `${e.clientX - paneRect.left + 20}px`;
              gridTooltip.style.top = `${e.clientY - paneRect.top - 40}px`;
              gridTooltip.style.opacity = "1";
            } else {
              if (gridTooltip) gridTooltip.style.opacity = "0";
            }
          });

          heatmapGridEl.addEventListener("mouseleave", () => {
            if (gridTooltip) gridTooltip.style.opacity = "0";
          });
        }

        const netModal = document.getElementById("ikg-net-modal");
        const netOverlay = document.getElementById("ikg-net-overlay");
        const closeNetLedger = () => {
          netModal?.classList.remove("open");
          netOverlay?.classList.remove("open");
        };
        const openNetLedger = () => {
          renderNetLedger();
          netModal?.classList.add("open");
          netOverlay?.classList.add("open");
        };
        const netRow = document.getElementById("ikg-net-row");
        netRow?.addEventListener("click", openNetLedger);
        netRow?.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          openNetLedger();
        });
        document.getElementById("nl-close")?.addEventListener("click", closeNetLedger);
        netOverlay?.addEventListener("click", closeNetLedger);
        netModal?.addEventListener("click", (e) => {
          const point = e.target.closest("[data-tape-date]");
          if (point) {
            const row = netModal.querySelector(`.nl-row[data-date="${point.getAttribute("data-tape-date")}"]`);
            const tape = row?.closest(".nl-tape");
            if (tape) tape.scrollTo({ top: row.offsetTop - (tape.clientHeight - row.offsetHeight) / 2, behavior: "smooth" });
            row?.classList.add("is-flash");
            setTimeout(() => row?.classList.remove("is-flash"), 1200);
            return;
          }
          if (e.target.closest("#nl-copy-csv")) {
            navigator.clipboard?.writeText(document.getElementById("nl-body")?.dataset.csv || "")
              .then(() => updateHeaderStatus("📋 Ledger copied as CSV", "var(--primary)"))
              .catch(() => updateHeaderStatus("❌ Clipboard blocked", "var(--danger)"));
            return;
          }
          const row = e.target.closest(".nl-row[data-date]");
          if (row) {
            closeNetLedger();
            document.querySelector(`#ikg-cal-grid .ikg-day[data-date="${row.getAttribute("data-date")}"]`)?.click();
          }
        });

        const dmOverlay = document.querySelector(".day-modal-overlay");
        // ==========================================
        // DAY MODAL & MANUAL OVERRIDE CONTROLLER
        // ==========================================
        const dmModal = document.getElementById("ikg-day-modal");
        let activeModalDate = null;
        let saveTimeout = null;

        const updateModalPreviewAndBadge = () => {
          if (!activeModalDate) return;
          const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
          const existingOv = overrides[activeModalDate];

          const badgeEl = document.getElementById("dm-override-badge");
          const removeBtn = document.getElementById("dm-btn-remove-override");
          const calcPreviewEl = document.getElementById("dm-calc-preview");

          const hasActiveOverride = !!(existingOv && (existingOv.manualIn || existingOv.manualOut));

          if (badgeEl) {
            if (hasActiveOverride) {
              badgeEl.innerText = "✏️ Overridden";
              badgeEl.style.display = "inline-block";
            } else {
              badgeEl.innerText = "";
              badgeEl.style.display = "none";
            }
          }
          if (removeBtn) {
            removeBtn.style.display = hasActiveOverride ? "block" : "none";
          }

          // Live Duration Preview Calculation
          const manIn = document.getElementById("dm-manual-in").value.trim();
          const manOut = document.getElementById("dm-manual-out").value.trim();
          if (manIn && manOut) {
            const [y, m, d] = activeModalDate.split('-');
            const inD = new Date(y, parseInt(m, 10)-1, d, ...manIn.split(':'));
            const outD = new Date(y, parseInt(m, 10)-1, d, ...manOut.split(':'));
            const diffHrs = Math.max(0, (outD - inD) / 3600000);
            calcPreviewEl.innerText = `Override Duration: ${diffHrs.toFixed(2)}h`;
            calcPreviewEl.style.color = "var(--primary)";
          } else {
            calcPreviewEl.innerText = "";
          }
        };

        const handleAutoSave = () => {
          if (!activeModalDate) return;
          const manIn = document.getElementById("dm-manual-in").value.trim();
          const manOut = document.getElementById("dm-manual-out").value.trim();
          const isIgnored = document.getElementById("dm-ignore-toggle").checked;

          const localCache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
          const record = localCache[activeModalDate];

          const toTimeInputStr = (ms) => {
            if (!ms) return "";
            const d = new Date(ms);
            const pad = (n) => String(n).padStart(2, "0");
            return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          };

          const nativeIn = record?.startTime ? toTimeInputStr(record.startTime) : "";
          const nativeOut = record?.endTime ? toTimeInputStr(record.endTime) : "";

          // Smart dirty detection: only an override if non-empty AND different from original punch
          const effectiveManualIn = (manIn && manIn !== nativeIn) ? manIn : null;
          const effectiveManualOut = (manOut && manOut !== nativeOut) ? manOut : null;

          let overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");

          // Only write override entry if manual times differ or ignore is active
          if (effectiveManualIn || effectiveManualOut || isIgnored) {
            overrides[activeModalDate] = {
              manualIn: effectiveManualIn,
              manualOut: effectiveManualOut,
              isIgnored: isIgnored,
            };
          } else {
            delete overrides[activeModalDate];
          }
          localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));

          const statusEl = document.getElementById("dm-save-status");
          if (statusEl) {
            statusEl.style.opacity = "1";
            clearTimeout(saveTimeout);
            saveTimeout = setTimeout(() => {
              statusEl.style.opacity = "0";
            }, 1200);
          }

          const ignoreWrap = document.getElementById("dm-ignore-wrap");
          if (ignoreWrap) ignoreWrap.classList.toggle("is-ignored", isIgnored);

          updateModalPreviewAndBadge();

          const cache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
          renderCalendar();
          if (activeTab === "stats") renderAnalytics(cache);
          if (activeTab === "audit") renderAudit(cache);
        };

        const renderDayModalContent = (dateStr) => {
          if (!dateStr) return;
          const snapshot = IKG_DataStore.buildSnapshot();
          const evalDay = evaluateDay(IKG_DataStore.getDayContext(dateStr, snapshot));
          const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
          const isIgnored = !!overrides[dateStr]?.isIgnored;
          const isSpoofed = !!(overrides[dateStr]?.manualIn || overrides[dateStr]?.manualOut);

          // 1. Title Date + Day of week
          const [y, m, d] = dateStr.split('-');
          const dObj = new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10));
          const fullDayName = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][dObj.getDay()];
          const titleDateSpan = document.getElementById("dm-date-label");
          if (titleDateSpan) titleDateSpan.innerText = dateStr;
          const dayNameSpan = document.getElementById("dm-day-name");
          if (dayNameSpan) dayNameSpan.innerText = fullDayName;

          // 2. Status Pills Group
          const pillGroupEl = document.getElementById("dm-pill-group");
          if (pillGroupEl) {
            let pills = [];
            if (evalDay.isPublicHoliday) {
              pills.push(`<span class="ikg-pill" style="background:var(--primary);">🎊 ${escapeAttr(evalDay.holidayName)}</span>`);
            } else if (evalDay.isWeekend) {
              pills.push(`<span class="ikg-pill" style="background:var(--bg-elevated); color:var(--text-muted); border:1px solid var(--border);">Weekend</span>`);
            }
            if (evalDay.isFullPTO) {
              pills.push(`<span class="ikg-pill ikg-pill--pto">🏝️ ${escapeAttr(evalDay.ptoType)}</span>`);
            } else if (evalDay.isPartialPTO) {
              pills.push(`<span class="ikg-pill ikg-pill--pto">🏝️ ${escapeAttr(evalDay.ptoType)} (${evalDay.ptoHrs}h)</span>`);
            }
            if (evalDay.isWFH) {
              pills.push(`<span class="ikg-pill ikg-pill--wfh">🏠 WFH</span>`);
            } else if (evalDay.effStart || evalDay.actualHrs > 0) {
              pills.push(`<span class="ikg-pill" style="background:var(--primary);">🏢 Office</span>`);
            }
            if (evalDay.isCorrected) {
              pills.push(`<span class="ikg-pill ikg-pill--fixed">✏️ HR Fixed</span>`);
            }
            pillGroupEl.innerHTML = pills.join("");
          }

          // 3. Day Overview Card
          const overviewEl = document.getElementById("dm-day-overview");
          if (overviewEl) {
            let inVal = evalDay.effStart ? formatTime(evalDay.effStart) : "--:--:--";
            let outVal = evalDay.effEnd ? formatTime(evalDay.effEnd) : (evalDay.effStart ? `<span style="color:var(--warn); font-size:13px;">Missing</span>` : "--:--:--");

            let punchSection = "";
            if (evalDay.isFullPTO) {
              punchSection = `
                <div style="text-align:center; padding:4px 0; color:var(--pto); font-weight:600; font-size:13px;">
                  🏖️ ${escapeAttr(evalDay.ptoType || "Leave")} · No punch required
                </div>
              `;
            } else if (evalDay.isPublicHoliday && !evalDay.effStart) {
              punchSection = `
                <div style="text-align:center; padding:4px 0; color:var(--primary); font-weight:600; font-size:13px;">
                  🎊 ${escapeAttr(evalDay.holidayName || "Public Holiday")} · Rest Day
                </div>
              `;
            } else if (!evalDay.effStart && !evalDay.effEnd) {
              punchSection = `
                <div style="text-align:center; padding:4px 0; color:var(--text-muted); font-size:12px;">
                  No punch records on this date
                </div>
              `;
            } else {
              punchSection = `
                <div class="dm-punch-row">
                  <div class="dm-punch-pod">
                    <span class="dm-punch-label">Clock In</span>
                    <span class="dm-punch-val">${inVal}</span>
                  </div>
                  <div class="dm-punch-sep">──</div>
                  <div class="dm-punch-pod" style="text-align:right;">
                    <span class="dm-punch-label">Clock Out</span>
                    <span class="dm-punch-val">${outVal}</span>
                  </div>
                </div>
              `;
            }

            let metricsLeft = "";
            let metricsRight = "";

            if (evalDay.isEventDay) {
              metricsLeft = `<span class="dm-metrics-label"><b>${evalDay.actualHrs.toFixed(2)}h</b> worked</span>`;
              metricsRight = `<span style="color:var(--text-muted); font-size:11px;">Event Day · Uncounted</span>`;
            } else if (evalDay.isFullPTO) {
              metricsLeft = `<span class="dm-metrics-label"><b>${evalDay.effectiveHrs.toFixed(2)}h</b> credit</span>`;
              metricsRight = `<span style="color:var(--pto); font-size:11px; font-weight:600;">Paid Leave</span>`;
            } else if (evalDay.isWorkingDay) {
              metricsLeft = `<span class="dm-metrics-label"><b>${evalDay.actualHrs.toFixed(2)}h</b> worked &nbsp;·&nbsp; <b>${evalDay.targetHrs.toFixed(2)}h</b> target</span>`;
              const flexBadge = evalDay.flexHrs >= 0
                ? `<span class="dm-metrics-flex good">+${evalDay.flexHrs.toFixed(2)}h flex</span>`
                : `<span class="dm-metrics-flex bad">${evalDay.flexHrs.toFixed(2)}h flex</span>`;
              metricsRight = flexBadge;
            } else if (evalDay.actualHrs > 0) {
              metricsLeft = `<span class="dm-metrics-label"><b>${evalDay.actualHrs.toFixed(2)}h</b> worked</span>`;
              metricsRight = `<span style="color:var(--primary); font-size:11px; font-weight:600;">Overtime</span>`;
            } else {
              metricsLeft = `<span class="dm-metrics-label">0.00h</span>`;
              metricsRight = `<span style="color:var(--text-muted); font-size:11px;">Rest Day</span>`;
            }

            let statusRow = "";
            if (evalDay.punctuality?.late) {
              statusRow = `<div class="dm-punctuality-row" style="color:var(--danger); margin-top:2px;"><span>⏰</span><span>Late in: ${escapeAttr(evalDay.punctuality.late.detail)}</span></div>`;
            } else if (evalDay.punctuality?.early) {
              statusRow = `<div class="dm-punctuality-row" style="color:var(--danger); margin-top:2px;"><span>⏰</span><span>Early out: ${escapeAttr(evalDay.punctuality.early.detail)}</span></div>`;
            } else if (evalDay.effStart && !evalDay.isEventDay && evalDay.isWorkingDay && !evalDay.isToday) {
              statusRow = `<div class="dm-punctuality-row" style="color:var(--success); margin-top:2px;"><span>✅</span><span>On Time</span></div>`;
            }

            overviewEl.innerHTML = `
              ${punchSection}
              <div class="dm-metrics-row">
                ${metricsLeft}
                ${metricsRight}
              </div>
              ${statusRow}
            `;
          }

          // 4. Ignore Card State
          const ignoreWrap = document.getElementById("dm-ignore-wrap");
          if (ignoreWrap) ignoreWrap.classList.toggle("is-ignored", isIgnored);

          // 5. Override Accordion: auto-open if manual override is active
          const overrideDetails = document.getElementById("dm-override-details");
          if (overrideDetails) overrideDetails.open = isSpoofed;

          const currentRecord = snapshot.cache[dateStr];
          for (const [field, value] of [["dm-manual-in", currentRecord?.startTime], ["dm-manual-out", currentRecord?.endTime]]) {
            document.getElementById(field).placeholder = value ? new Date(value).toTimeString().slice(0, 8) : "--:--:--";
          }
          showOfficeStatus(dateStr);
          renderDayModalNotes(dateStr);
          updateModalPreviewAndBadge();
        };

        // Remove Override Button Listener
        document.getElementById("dm-btn-remove-override").addEventListener("click", () => {
          if (!activeModalDate) return;
          let overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
          delete overrides[activeModalDate];
          localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));

          document.getElementById("dm-manual-in").value = "";
          document.getElementById("dm-manual-out").value = "";
          document.getElementById("dm-ignore-toggle").checked = false;

          IkgLog.info(`🗑️ Removed manual override for ${activeModalDate}`);
          renderDayModalContent(activeModalDate);

          const cache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
          renderCalendar();
          if (activeTab === "stats") renderAnalytics(cache);
          if (activeTab === "audit") renderAudit(cache);
        });

        const inputIn = document.getElementById("dm-manual-in");
        const inputOut = document.getElementById("dm-manual-out");
        const ignoreToggle = document.getElementById("dm-ignore-toggle");

        if (inputIn) inputIn.addEventListener("input", handleAutoSave);
        if (inputOut) inputOut.addEventListener("input", handleAutoSave);
        if (ignoreToggle) ignoreToggle.addEventListener("change", handleAutoSave);

        const calGrid = document.getElementById("ikg-cal-grid");
        if (calGrid) {
          calGrid.addEventListener("click", (e) => {
            const dayEl = e.target.closest(".ikg-day:not(.empty)");
            if (dayEl) {
              activeModalDate = dayEl.getAttribute("data-date");
              sanitizeOverrides();

              const overrides = JSON.parse(localStorage.getItem(OVERRIDES_KEY) || "{}");
              const localCache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
              const record = localCache[activeModalDate];

              const toTimeInputStr = (ms) => {
                if (!ms) return "";
                const d = new Date(ms);
                const pad = (n) => String(n).padStart(2, "0");
                return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
              };

              const nativeIn = record?.startTime ? toTimeInputStr(record.startTime) : "";
              const nativeOut = record?.endTime ? toTimeInputStr(record.endTime) : "";

              if (inputIn) {
                inputIn.value = overrides[activeModalDate]?.manualIn || "";
                inputIn.placeholder = nativeIn || "--:--:--";
              }
              if (inputOut) {
                inputOut.value = overrides[activeModalDate]?.manualOut || "";
                inputOut.placeholder = nativeOut || "--:--:--";
              }

              if (ignoreToggle)
                ignoreToggle.checked = !!overrides[activeModalDate]?.isIgnored;

              renderDayModalContent(activeModalDate);

              if (dmModal) dmModal.classList.add("open");
            }
          });
        }

        const closeBtn = document.getElementById("dm-close-btn");
        if (closeBtn) {
          closeBtn.addEventListener("click", () => {
            if (dmModal) dmModal.classList.remove("open");
          });
        }

        document.addEventListener("click", (e) => {
          if (dmModal && dmModal.classList.contains("open")) {
            if (
              !dmModal.contains(e.target) &&
              !e.target.closest(".ikg-day") &&
              !e.target.closest(".ikg-heat-sq")
            ) {
              dmModal.classList.remove("open");
            }
          }
        });

        document.querySelectorAll(".view-toggle").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            document
              .querySelectorAll(".view-toggle")
              .forEach((b) => b.classList.remove("active"));
            e.target.classList.add("active");
            currentAnalyticsView = e.target.getAttribute("data-view");
            renderAnalytics(JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
          });
        });

        const overrideCheckbox = document.getElementById("set-use-overrides");
        if (overrideCheckbox) {
          overrideCheckbox.checked = getSettings().useManualOverrides;
          overrideCheckbox.addEventListener("change", (e) => {
            const s = getSettings();
            s.useManualOverrides = e.target.checked;
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
            renderCalendar();
          });
        }

        [["set-autopilot-attendance", "attendance"], ["set-autopilot-deel", "deel"]].forEach(([id, key]) => {
          const box = document.getElementById(id);
          if (!box) return;
          box.checked = autopilotPrefs()[key];
          box.addEventListener("change", (e) => {
            GM_setValue(AUTOPILOT_KEY, { ...autopilotPrefs(), [key]: e.target.checked });
            IkgLog.info(`Autopilot ${key} sign-in ${e.target.checked ? "on" : "off"}`);
          });
        });

        dmOverlay.addEventListener("click", () => {
          dmOverlay.classList.remove("open");
          dmModal.classList.remove("open");
        });

        let tempMp3Data = null;
        let tempMp3Name = "";
        let tempImgData = null;
        let tempImgName = "";

        const autoSaveSettings = async () => {
          const settings = getSettings();
          settings.soundType = document.getElementById("set-sound").value;
          settings.snoozeMins =
            parseFloat(document.getElementById("set-snooze").value) || 5;
          settings.snoozeUnit = document.getElementById("set-snooze-unit").value;
          settings.triggerUnit = document.getElementById("set-trigger-unit").value;
          settings.useFlexDef = document.getElementById("set-use-flex").checked;
          settings.showSeconds = document.getElementById("set-show-secs").checked;
          settings.autoSetAlarm = document.getElementById("set-auto-alarm").checked;
          settings.manualShift = document.getElementById("set-manual-shift").value;
          settings.alarmImgType = document.getElementById("set-img-type").value;
          settings.pulseSpeed =
            parseFloat(document.getElementById("set-pulse-speed").value) || 0;

          const overrideCheckbox = document.getElementById("set-use-overrides");
          if (overrideCheckbox)
            settings.useManualOverrides = overrideCheckbox.checked;

          const wfhCheckbox = document.getElementById("set-include-wfh");
          if (wfhCheckbox)
            settings.includeWfhInHours = wfhCheckbox.checked;

          const syncDaysEl = document.getElementById("set-sync-days");
          if (syncDaysEl) settings.syncDays = parseInt(syncDaysEl.value, 10) || 7;

          const volVal = parseFloat(document.getElementById("set-volume").value);
          settings.volume = isNaN(volVal) ? 0.8 : volVal;

          const triggersStr = document.getElementById("set-triggers").value;
          settings.triggers = triggersStr
            .split(",")
            .map((s) => parseFloat(s.trim()))
            .filter((n) => !isNaN(n))
            .sort((a, b) => a - b);
          if (settings.triggers.length === 0) settings.triggers = [0];

          if (settings.soundType === "custom" && tempMp3Data) {
            await IKG_DB.save("custom_alarm_mp3", tempMp3Data);
            settings.mp3Name = tempMp3Name;
          }
          if (settings.alarmImgType === "custom" && tempImgData) {
            await IKG_DB.save("custom_alarm_img", tempImgData);
            settings.alarmImgName = tempImgName;
          }

          localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
          IkgLog.info("Auto-saved Settings", settings);
          renderCalendar();
          updateHeaderStatus("✅ Settings Saved", "var(--success)");

        };

        [
          "set-sound",
          "set-img-type",
          "set-pulse-speed",
          "set-snooze",
          "set-snooze-unit",
          "set-trigger-unit",
          "set-use-flex",
          "set-show-secs",
          "set-include-wfh",
          "set-auto-alarm",
          "set-manual-shift",
          "set-volume",
          "set-use-overrides",
          "set-sync-days",
        ].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener("change", autoSaveSettings);
        });

        document.getElementById("set-volume").addEventListener("input", (e) => {
          const val = parseFloat(e.target.value);
          document.getElementById("set-volume-val").innerText =
            `${Math.round(val * 100)}%`;
          if (AudioEngine.isPlaying && AudioEngine.audioEl) {
            AudioEngine.audioEl.volume = val;
          }
        });

        document.getElementById("set-sound").addEventListener("change", (e) => {
          const wrap = document.getElementById("set-upload-wrap");
          if (e.target.value === "custom") wrap.classList.add("visible");
          else wrap.classList.remove("visible");
        });

        document
          .getElementById("set-img-type")
          .addEventListener("change", async (e) => {
            const wrap = document.getElementById("set-img-upload-wrap");
            const preview = document.getElementById("set-img-preview");
            if (e.target.value === "custom") {
              wrap.classList.add("visible");
              if (tempImgData) preview.src = tempImgData;
              else {
                const savedImg = await IKG_DB.get("custom_alarm_img");
                preview.src =
                  savedImg || "https://attendance.iki-utl.cc/favicon.png";
              }
            } else {
              wrap.classList.remove("visible");
              preview.src = DEFAULT_GIF_URL;
            }
          });

        document
          .getElementById("set-file-input")
          .addEventListener("change", (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = (ev) => {
              tempMp3Data = ev.target.result;
              tempMp3Name = file.name;
              document.getElementById("set-file-name").innerText =
                `Selected: ${file.name}`;
              autoSaveSettings();
            };
            reader.readAsDataURL(file);
          });

        document.getElementById("set-img-input").addEventListener("change", (e) => {
          const file = e.target.files[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            tempImgData = ev.target.result;
            tempImgName = file.name;
            document.getElementById("set-img-name").innerText =
              `Selected: ${file.name}`;
            document.getElementById("set-img-preview").src = tempImgData;
            autoSaveSettings();
          };
          reader.readAsDataURL(file);
        });

        let isPreviewing = false;
        document
          .getElementById("ikg-btn-preview")
          .addEventListener("click", async (e) => {
            const btn = e.target;
            if (isPreviewing) {
              AudioEngine.stop();
              isPreviewing = false;
              btn.innerText = "▶️ Play";
              btn.style.borderColor = "var(--primary)";
              btn.style.color = "var(--primary)";
            } else {
              const type = document.getElementById("set-sound").value;
              if (type === "custom" && tempMp3Data) {
                AudioEngine.stop();
                AudioEngine.isPlaying = true;
                AudioEngine.audioEl = new Audio(tempMp3Data);
                AudioEngine.audioEl
                  .play()
                  .catch((e) => IkgLog.error("Preview failed", e));
              } else {
                await AudioEngine.play(type);
              }
              isPreviewing = true;
              btn.innerText = "⏹️ Stop";
              btn.style.borderColor = "var(--danger)";
              btn.style.color = "var(--danger)";
            }
          });

        let hasAutoSynced = false;
        // Office requests share a serial queue. A manual refresh can run between
        // catch-up batches, even while the other providers are still syncing.
        const officeKey = "IKG_OFFICE_CHECKS_" + APP_VER;
        const readCache = () => JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
        const readChecks = () => {
          try {
            const checks = JSON.parse(localStorage.getItem(officeKey) || "{}");
            return checks && typeof checks === "object" && !Array.isArray(checks) ? checks : {};
          } catch { return {}; } // missing freshness simply requires another read
        };
        const dayButton = document.getElementById("dm-refresh");
        const dayStatus = document.getElementById("dm-office-status");
        const refreshing = new Set(), problems = new Map();
        let officeQueue = Promise.resolve(), officeJob = null, retryAt = 0, retryDelay = 30000;
        let awaitingLogin = false, officeWarning = "", nextOfficeCheck = 0, openingDays = 0;

        const dayLimit = (day) => {
          if (day > officeDate(Date.now())) return "Future date";
          if (day < officeDate(Date.now(), -ATTENDANCE_API_WINDOW_DAYS)) return "Outside 90-day office history";
          return "";
        };
        function showOfficeStatus(day) {
          const limit = dayLimit(day), busy = refreshing.has(day);
          const stamp = readChecks()[day];
          const rec = readCache()[day];
          const time = stamp ? new Date(stamp).toLocaleString("en-GB", {
            month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
          }) : "";
          const summary = !stamp ? "Office · not checked yet" :
            rec?.officeIn || rec?.officeOut ? "Office checked " + time : "No office punches · " + time;
          dayButton.disabled = !!limit || busy;
          dayButton.textContent = busy ? "Refreshing…" : "Refresh this day";
          dayStatus.textContent = limit || (busy ? "Checking office records…" : problems.get(day) ||
            (shortOfficePair(rec) ? "Under 1 min · " + summary : summary));
          dayStatus.style.color = problems.has(day) || shortOfficePair(rec) ? "var(--warn)" : "var(--text-muted)";
        }
        function repaintOffice() {
          renderCalendar();
          if (activeTab === "stats") renderAnalytics(readCache());
          if (activeTab === "audit") renderAudit(readCache());
          if (activeModalDate && dmModal.classList.contains("open")) {
            const details = document.getElementById("dm-override-details");
            const expanded = details.open;
            renderDayModalContent(activeModalDate);
            details.open = expanded;
          }
        }
        function queueOffice(dates, manual = false) {
          const task = officeQueue.then(async () => {
            if (!authToken) throw new Error("Office sign-in pending");
            const started = Date.now();
            const through = officeDate(dates.at(-1) + "T12:00", 1);
            const url = API_BASE + "/attendance/range?from=" + dates[0] + "&to=" + through;
            const rows = await readOfficeRange(window.fetch.bind(window), url, authToken);
            // Rebase on current storage after the network wait. Commit cache before
            // freshness so closing the tab or a storage error cannot skip a retry.
            const next = officeMerge(readCache(), readChecks(), dates, rows, started);
            for (const day of Object.keys(next.checks)) if (dayLimit(day)) delete next.checks[day];
            localStorage.setItem(CACHE_KEY, JSON.stringify(next.cache));
            localStorage.setItem(officeKey, JSON.stringify(next.checks));
            sessionStorage.removeItem("IKG_RELOAD_ATTEMPTS");
            for (const day of dates) {
              if (next.missing.includes(day)) problems.set(day, "Incomplete office data · saved punches kept");
              else problems.delete(day);
            }
            if (manual || dates.includes(activeModalDate)) repaintOffice();
            return next.missing.length;
          });
          officeQueue = task.catch(() => {}); // an error must not poison later requests
          return task;
        }
        const scheduleOfficeRetry = () => {
          awaitingLogin = !authToken;
          retryAt = Date.now() + retryDelay;
          retryDelay = Math.min(300000, retryDelay * 2);
          officeWarning = awaitingLogin ? "Office · waiting for sign-in" : "Office incomplete · will retry";
          updateHeaderStatus(officeWarning, "var(--warn)");
        };
        const refreshOffice = (workingDays = 0) => {
          if (workingDays) openingDays = workingDays;
          if (officeJob) return officeJob;
          officeJob = (async () => {
            try {
              if (!authToken && !(await waitForAuthToken())) throw new Error("Office sign-in pending");
              const plan = officePlan(Date.now(), readChecks(), readCache(), openingDays);
              // A forced range can include recently checked dates. Leave unfinished
              // batches due even if this page is closed or a request fails.
              const pending = readChecks();
              for (const day of plan.flat()) delete pending[day];
              if (plan.length) localStorage.setItem(officeKey, JSON.stringify(pending));
              openingDays = 0;
              const deadline = Date.now() + 27000;
              let missing = 0;
              for (const dates of plan) {
                if (Date.now() > deadline) throw new Error("Office catch-up paused");
                missing += await queueOffice(dates);
              }
              if (missing) throw new Error("Missing office records");
              if (officeWarning) updateHeaderStatus("Office refreshed", "var(--success)");
              officeWarning = "";
              retryAt = 0;
              retryDelay = 30000;
              awaitingLogin = false;
              return true;
            } catch (err) {
              IkgLog.warn("Office catch-up:", err.message);
              scheduleOfficeRetry();
              return false;
            } finally {
              nextOfficeCheck = Date.now() + 300000;
              repaintOffice();
            }
          })().finally(() => { officeJob = null; });
          return officeJob;
        };
        dayButton.addEventListener("click", async () => {
          const day = activeModalDate;
          if (!day || dayLimit(day) || refreshing.has(day)) return;
          refreshing.add(day);
          showOfficeStatus(day);
          try {
            const checks = readChecks();
            delete checks[day];
            localStorage.setItem(officeKey, JSON.stringify(checks));
            if (await queueOffice([day], true)) scheduleOfficeRetry();
            else if (officeWarning) retryAt = Date.now();
          } catch (err) {
            problems.set(day, authToken ? "Refresh failed · saved punches kept" : "Sign in to refresh office records");
            scheduleOfficeRetry();
            IkgLog.warn("Day refresh:", err.message);
          } finally {
            refreshing.delete(day);
            if (day === activeModalDate) showOfficeStatus(day);
          }
        });
        const officeTick = () => {
          if (!hasAutoSynced || officeJob || !authToken || document.hidden || navigator.onLine === false) return;
          if (awaitingLogin || Date.now() >= (retryAt || nextOfficeCheck)) refreshOffice();
        };
        document.addEventListener("visibilitychange", officeTick);
        window.addEventListener("online", () => { if (retryAt) retryAt = Date.now(); officeTick(); });
        window.addEventListener("pageshow", officeTick);
        setInterval(officeTick, 5000);



        const autoSyncTick = () => {
          const fetchBtn = document.getElementById("ikg-btn-fetch");
          if (!fetchBtn || isFetchingData) return;
          if (!hasAutoSynced) {
            hasAutoSynced = true;
            IkgLog.info(`Initial Page Load detected. Auto-triggering full data sync${authToken ? "" : " (Deel + WFH start now, AWS waits for sign-in)"}...`);
            fetchBtn.disabled = false;
            fetchBtn.click();
            return;
          }
          if (authToken && fetchBtn.disabled) fetchBtn.disabled = false;
        };
        setTimeout(autoSyncTick, 0);
        setInterval(autoSyncTick, 500);

  // ==========================================
  // 2. UNIVERSAL SMART CATCH-UP SYNC LISTENER
  // ==========================================
  document
    .getElementById("ikg-btn-fetch")
    .addEventListener("click", async (e) => {
      IkgLog.info("Sync Triggered via Progressive Catch-Up Protocol.");
      const btn = document.getElementById("ikg-btn-fetch");
      btn.disabled = true;
      isFetchingData = true;

      const isForceRescan = e && e.shiftKey;

      const syncStatus = { aws: "⏳", wfh: "⏳", deel: "⏳" };
      const updateSyncProgressUI = () => {
        updateHeaderStatus(
          `⚡ Syncing: AWS ${syncStatus.aws} | WFH ${syncStatus.wfh} | Deel ${syncStatus.deel}`,
          "var(--primary)"
        );
      };

      const triggerUIRefresh = () => {
        repaintOffice();
        if (activeTab === "pto") renderPtoTab();
        if (activeTab === "overtime") renderOvertimeTab();
        if (activeTab === "rules") renderSpecialDaysCard();
      };

      try {
        let localCache = readCache();
        const todayReal = new Date();
        const todayStr = toYMD(todayReal);
        const runAttendanceSync = async () => {
          syncStatus.aws = "🔄";
          updateSyncProgressUI();
          const ok = await refreshOffice(getSettings().syncDays || 7);
          syncStatus.aws = ok ? "✅" : "⚠️";
          updateSyncProgressUI();
        };

        // 🎯 TASK 2: Deel PTO Sync
        // =========================================================================
        const runDeelSync = async () => {
          syncStatus.deel = "🔄";
          updateSyncProgressUI();

          await fetchAndParseDeelPTO();

          syncStatus.deel = "✅";
          updateSyncProgressUI();
          triggerUIRefresh(); // 🎨 Immediate UI update with PTO pills
        };

        // =========================================================================
        // 🎯 TASK 3: Targeted WFH Sync (Fixed 12h/24h Time Parser for Sept 23)
        // =========================================================================
        const WFH_ROUTINE_LIMIT = 7;
        const WFH_PARALLEL_DATES = 2;
        let wfhExpired = false;

        const monthKey = (y, m) => `${y}-${String(m).padStart(2, "0")}`;
        const prevMonthDate = new Date(todayReal.getFullYear(), todayReal.getMonth() - 1, 1);
        const monthsToScan = [...new Set([
          monthKey(todayReal.getFullYear(), todayReal.getMonth() + 1),
          monthKey(prevMonthDate.getFullYear(), prevMonthDate.getMonth() + 1),
          monthKey(currentViewYear, currentViewMonth),
        ])];
        const getWednesday = (d) => {
          const date = new Date(d);
          const day = date.getDay();
          const diff = date.getDate() - day + (day === 0 ? -4 : 3);
          return new Date(date.setDate(diff));
        };
        const currentWed = getWednesday(todayReal);
        const lastWed = new Date(currentWed);
        lastWed.setDate(lastWed.getDate() - 7);
        const alwaysCheck = new Set([toYMD(currentWed), toYMD(lastWed), todayStr]);

        const pickWfhDates = () => {
          localCache = readCache();
          const wfhSnapshot = IKG_DataStore.buildSnapshot();
          const candidates = monthsToScan.flatMap((month) => {
            const [y, m] = month.split("-").map(Number);
            return Array.from({ length: new Date(y, m, 0).getDate() }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)
              .filter((dStr) => dStr <= todayStr)
              .map((dStr) => {
                const dayOfWeek = new Date(y, m - 1, Number(dStr.slice(8))).getDay();
                if (dayOfWeek === 0 || dayOfWeek === 6 || IKG_DataStore.holidaysFor(dStr, wfhSnapshot)[dStr]) return null;
                const evalDay = evaluateDay(IKG_DataStore.getDayContext(dStr, wfhSnapshot));
                if (evalDay.isFullPTO) return null;
                const record = localCache[dStr] || {};
                return {
                  dateStr: dStr,
                  shortfallCode: evalDay.shortfall?.code ?? null,
                  gasSynced: !isForceRescan && !!record.gasSynced,
                  needsMigration: (record.gasSynced || record.isWFH) && record.gasSchemaVer !== GAS_SCHEMA_VER,
                  isShort: evalDay.targetHrs > 0 && evalDay.actualHrs < evalDay.targetHrs,
                  gasCheckedAt: record.gasCheckedAt,
                  isForced: isForceRescan || alwaysCheck.has(dStr),
                };
              })
              .filter(Boolean);
          });
          return IkgWorkRules.pickWfhSyncDates(candidates, { nowMs: Date.now(), limit: WFH_ROUTINE_LIMIT });
        };

        const mergeGasDate = (dStr, gasRecords, requests) => {
          if (wfhExpired) return;
          localCache = readCache();
          const existing = localCache[dStr] || {};
          const { punches, unknownRequests } = IkgWorkRules.classifyGasPunches(gasRecords, requests, dStr);
          if (unknownRequests.length) IkgLog.warn(`[GAS] ${dStr} has correction requests of unknown type`, unknownRequests);

          const hasOfficeFields = existing.officeIn !== undefined || existing.officeOut !== undefined;
          const office = hasOfficeFields
            ? { officeIn: existing.officeIn ?? null, officeOut: existing.officeOut ?? null }
            : legacyOfficePunches(dStr, existing, punches);
          const next = withResolvedPunches(dStr, {
            ...existing, ...office, gasPunches: punches, gasSynced: true, gasSchemaVer: GAS_SCHEMA_VER, gasCheckedAt: Date.now(),
          });
          localCache[dStr] = next;
          localStorage.setItem(CACHE_KEY, JSON.stringify(localCache));

          const describe = (rec) =>
            `IN ${rec.startTime ? formatTime(rec.startTime) : "--"} | OUT ${rec.endTime ? formatTime(rec.endTime) : "--"}`;
          const sourceLog = `in:${next.punchSources.in?.source ?? "-"} out:${next.punchSources.out?.source ?? "-"} wfh:${next.isWFH} fixes:${next.corrections.length}`;
          const isChanged = describe(existing) !== describe(next) || !!existing.isWFH !== next.isWFH || (existing.corrections?.length ?? 0) !== next.corrections.length;

          if (isChanged && !isForceRescan) {
            if (!window.ikgUpdatedDates) window.ikgUpdatedDates = new Set();
            window.ikgUpdatedDates.add(dStr);
            IkgLog.info(`✨ GAS RECORD CHANGED [${dStr}]: ${describe(next)} (${next.workHours}h) | ${sourceLog}`);
          } else {
            IkgLog.debug(`🏠 GAS Merged [${dStr}]: ${describe(next)} (${next.workHours}h) | ${sourceLog}`);
          }
        };

        let gasData = null;
        let gasRefreshed = false;
        let wfhDone = 0;
        let wfhTotal = 0;
        const wfhAttempted = new Set();

        const fetchWfhBatch = async (dates, batchGasData) => {
          const requestsByMonth = new Map();
          const requestsFor = async (dateStr) => {
            const months = IkgWorkRules.gasRequestMonths(dateStr, todayStr);
            const lists = await Promise.all(
              months.map((month) => {
                if (!requestsByMonth.has(month)) requestsByMonth.set(month, fetchGasRequests(month, batchGasData));
                return requestsByMonth.get(month);
              }),
            );
            return lists.some((list) => list === null) ? null : lists.flat();
          };
          const outcomes = await IkgWorkRules.mapPool(dates, WFH_PARALLEL_DATES, async (dStr) => {
            const [gasRecords, requests] = await Promise.all([fetchGasRecords(dStr, batchGasData), requestsFor(dStr)]);
            if (gasRecords === null || requests === null) return false;
            mergeGasDate(dStr, gasRecords, requests);
            wfhDone++;
            syncStatus.wfh = `(${wfhDone}/${wfhTotal})`;
            updateSyncProgressUI();
            return true;
          });
          outcomes.filter((o) => !o.ok).forEach((o) => IkgLog.error("Error merging WFH date:", o.error));
          return dates.filter((_, i) => !(outcomes[i].ok && outcomes[i].value));
        };

        const fetchWfhDates = async (dates) => {
          const fresh = dates.filter((d) => !wfhAttempted.has(d));
          if (!fresh.length || !gasData) return;
          fresh.forEach((d) => wfhAttempted.add(d));
          wfhTotal += fresh.length;
          const timeoutsBefore = gasTimeoutCount;
          let failed = await fetchWfhBatch(fresh, gasData);
          const failedOnlyByTimeout = failed.length > 0 && gasTimeoutCount - timeoutsBefore >= failed.length;
          if (failed.length && !gasRefreshed && !failedOnlyByTimeout) {
            gasRefreshed = true;
            const ageMs = gasTokenAgeMs(gasData);
            IkgLog.warn(`[GAS] ${failed.length} date(s) failed with the cached WFH token${ageMs === null ? "" : ` (age ${Math.round(ageMs / 60000)} min)`}; refreshing it once`);
            const refreshed = await ensureGasToken({ force: true });
            if (refreshed?.token) {
              gasData = refreshed;
              failed = await fetchWfhBatch(failed, gasData);
            }
          }
          failed.forEach((d) => IkgLog.warn(`[GAS] ${d} skipped, will retry next sync`));
          if (wfhExpired) return;
          triggerUIRefresh();
        };

        const runWfhSync = async (gasTokenPromise, otherSourcesDone) => {
          syncStatus.wfh = "🔄";
          updateSyncProgressUI();

          gasData = await gasTokenPromise;
          if (!gasData || !gasData.token) {
            syncStatus.wfh = "⚠️";
            updateSyncProgressUI();
            return;
          }

          const optimistic = pickWfhDates();
          IkgLog.info(`⚡ WFH pass 1 (cached data): ${optimistic.urgent.length} missing-attendance date(s) first, then ${optimistic.routine.length} routine:`, optimistic);
          await fetchWfhDates(optimistic.urgent);
          await fetchWfhDates(optimistic.routine);

          await otherSourcesDone.catch(() => null);
          const confirmed = pickWfhDates();
          const extra = [...confirmed.urgent, ...confirmed.routine].filter((d) => !wfhAttempted.has(d));
          if (extra.length) IkgLog.info(`⚡ WFH pass 2 (fresh AWS + Deel): ${extra.length} more date(s):`, extra);
          await fetchWfhDates(extra);

          if (wfhExpired) return;
          syncStatus.wfh = wfhDone === wfhTotal ? "✅" : "⚠️";
          updateSyncProgressUI();
        };

        updateSyncProgressUI();

        const syncStartedAt = Date.now();
        const sourceMs = {};
        const SYNC_SOURCE_DEADLINE_MS = 60000;
        const timed = (name, task) => {
          const startedAt = Date.now();
          const run = Promise.resolve().then(task)
            .catch((error) => IkgLog.error(`❌ ${name} sync failed`, error?.message || error))
            .finally(() => { sourceMs[name] = Date.now() - startedAt; });
          return IkgWorkRules.withDeadline(run, SYNC_SOURCE_DEADLINE_MS, () => {
            IkgLog.warn(`⏰ ${name} sync gave up after ${SYNC_SOURCE_DEADLINE_MS / 1000}s`);
            if (name === "wfh") wfhExpired = true;
            if (name in syncStatus) syncStatus[name] = "⚠️";
            updateSyncProgressUI();
            return null;
          });
        };
        const runSpecialDaysSync = () => syncSpecialDays({ force: true }).then((changed) => changed && triggerUIRefresh());
        const gasTokenPromise = timed("wfhToken", () => ensureGasToken());
        const otherSourcesDone = Promise.all([
          timed("aws", runAttendanceSync),
          timed("deel", runDeelSync),
          timed("specialDays", runSpecialDaysSync),
        ]);
        await Promise.all([otherSourcesDone, timed("wfh", () => runWfhSync(gasTokenPromise, otherSourcesDone))]);
        const syncSecs = ((Date.now() - syncStartedAt) / 1000).toFixed(1);
        IkgLog.info(`⏱️ Sync finished in ${syncSecs}s`, sourceMs);
        IkgLog.info("⏱️ Background requests (ms after sync start)", gmRequestTimings(syncStartedAt));

        const finishStatus = () => {

          if (officeWarning) updateHeaderStatus(officeWarning, "var(--warn)");
          else if (Object.values(syncStatus).some(status => status !== "✅")) updateHeaderStatus("Sync incomplete · check sources", "var(--warn)");
          else updateHeaderStatus(`✅ Synced in ${syncSecs}s`, "var(--success)");
        };

        // 🎯 STEP 3: Handle Active Visibility Glow Clear
        const glowCount = window.ikgUpdatedDates ? window.ikgUpdatedDates.size : 0;
        if (glowCount > 0 && !officeWarning) {
          updateHeaderStatus(`✨ ${glowCount} Days Updated!`, "var(--primary)");

          // Trigger initial render so the glow appears
          triggerUIRefresh();

          // Start active view accumulator (only counts while tab is visible)
          ActiveGlowTracker.start(() => {
            if (window.ikgUpdatedDates) window.ikgUpdatedDates.clear();
            triggerUIRefresh();
            finishStatus();
            IkgLog.info("✨ Active 8-second viewing duration completed. Glow cleared.");
          });
        } else {
          finishStatus();
        }

      } catch (err) {
        IkgLog.error("Critical Sync Error", err);
        updateHeaderStatus("❌ Sync Error", "var(--danger)");
      } finally {
        btn.disabled = false;
        isFetchingData = false;
      }
    });
      }

      if (document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", buildUI);
      else buildUI();
    })();
