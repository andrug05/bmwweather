'use strict';

// Keep the service as root for report discovery and file access. Only the
// network operations temporarily use the UID/GID granted by mgu-uplink.
async function withUplinkIdentity(fn) {
  if (typeof process.geteuid !== 'function' || typeof process.seteuid !== 'function') {
    throw new Error('Node runtime does not support effective-UID switching');
  }
  const originalUid = process.geteuid();
  const originalGid = typeof process.getegid === 'function' ? process.getegid() : 0;
  if (originalUid === 0) {
    process.setegid(12214);
    process.seteuid(12257);
  } else if (originalUid !== 12257) {
    throw new Error('Diagnostics network check requires UID 12257; got ' + originalUid);
  }
  try {
    return await fn();
  } finally {
    if (originalUid === 0) {
      process.seteuid(0);
      process.setegid(originalGid);
    }
  }
}

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const https = require('https');
const zlib = require('zlib');
const net = require('net');

const OAP_ROOT = '/var/opt/public/oap';
const WEATHER_DATA = '/var/opt/public/oap/oap_12214/data';
const CACHE = path.join(WEATHER_DATA, 'weatherDataCache.json');
const BRIDGE_REPORT = path.join(WEATHER_DATA, 'bmwweather-bridge-status.json');
const APP_ID = 'andrug_bmwweather_diagnostics';
const APP_REGISTRY = path.join(OAP_ROOT, 'oap_12201', 'data', 'apps', APP_ID + '.json');
const BRIDGE_DIR = '/var/opt/andrug-bmwweather-bridge/current';
const BRIDGE_UNIT = 'andrug-bmwweather-bridge.service';
// This systemd tool starts as root; its MGU Store grant is UID 12257.
// Do not use process.getuid() here: it returns 0 and points diagnostics at oap_0.
const OWN_UID = 12257;
const OWN_LEASE = path.join(OAP_ROOT, 'oap_' + OWN_UID, 'data', 'uplink.json');
const SYSTEM_LEASE = '/run/mgu-uplink/lease.json';
const API = 'wttr.in';
const FALLBACK_DNS = ['1.1.1.1', '8.8.8.8'];
const API_PATH = '/Yoshkar-Ola?format=j1&lang=ru';
const USER_AGENT = 'BMWWeatherDiagnostics/0.1.0 https://github.com/andrug05/bmwweather/issues';
const API_MIN_INTERVAL = 3 * 60 * 60 * 1000; // cache successful responses only
const LOOP_INTERVAL = 5 * 60 * 1000;

let apiMemo = null;
let apiCheckedAt = 0;
let appDataCache = null;
let appDataCheckedAt = 0;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function diagnosticsAppDataDir() {
  const now = Date.now();
  if (now - appDataCheckedAt < 30000) return appDataCache;
  appDataCheckedAt = now;
  appDataCache = null;
  const registry = readJson(APP_REGISTRY);
  const registeredUid = registry && Number(registry.userId);
  if (Number.isInteger(registeredUid) && registeredUid > 0) {
    const data = path.join(OAP_ROOT, 'oap_' + registeredUid, 'data');
    if (fs.existsSync(data)) {
      appDataCache = data;
      return appDataCache;
    }
  }
  try {
    fs.readdirSync(OAP_ROOT).forEach(name => {
      if (appDataCache || !/^oap_\d+$/.test(name)) return;
      const root = path.join(OAP_ROOT, name);
      const pkg = readJson(path.join(root, 'source', 'package.json'));
      if (pkg && pkg.name === APP_ID && fs.existsSync(path.join(root, 'data'))) {
        appDataCache = path.join(root, 'data');
      }
    });
  } catch (e) {}
  return appDataCache;
}
function statInfo(file) {
  try {
    const s = fs.statSync(file);
    return { exists: true, readable: true, bytes: s.size, mtime: s.mtime.toISOString(), mode: (s.mode & 0o777).toString(8), uid: s.uid, gid: s.gid };
  } catch (e) {
    return { exists: false, readable: false, error: e.code || e.message };
  }
}
function result(status, details, extra) {
  const x = { status: status, details: details };
  if (extra) Object.keys(extra).forEach(k => { x[k] = extra[k]; });
  return x;
}
function processInfo() {
  let found = [];
  try {
    fs.readdirSync('/proc').filter(x => /^\d+$/.test(x)).forEach(pid => {
      try {
        const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' ');
        if (cmd.indexOf('andrug-bmwweather-bridge') !== -1 || cmd.indexOf('/bridge.js') !== -1) {
          const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
          const m = status.match(/^Uid:\s+(\d+)/m);
          found.push({ pid: Number(pid), uid: m ? Number(m[1]) : null, command: cmd.trim().slice(0, 180) });
        }
      } catch (e) {}
    });
  } catch (e) {}
  return found;
}
function findLeaseFiles() {
  const found = [];
  function add(file, source) {
    const raw = readJson(file);
    const st = statInfo(file);
    found.push({
      path: file, source: source, exists: st.exists, readable: !!raw,
      uid: st.uid === undefined ? null : st.uid,
      gid: st.gid === undefined ? null : st.gid,
      mode: st.mode || null,
      lease: raw ? {
        ip: raw.ip || null, interface: raw.interface || null,
        router: raw.router || null, dns: Array.isArray(raw.dns) ? raw.dns : [],
        updated: raw.updated || null, leaseSeconds: raw.leaseSeconds || null
      } : null,
      error: st.error || null
    });
  }
  add(OWN_LEASE, 'diagnostics-fixed-uid-path');
  add(SYSTEM_LEASE, 'system');
  try {
    fs.readdirSync(OAP_ROOT).filter(x => /^oap_\d+$/.test(x)).forEach(name => {
      const file = path.join(OAP_ROOT, name, 'data', 'uplink.json');
      if (file !== OWN_LEASE) add(file, name);
    });
  } catch (e) {}
  return found;
}
function uplinkRuntimeInfo() {
  const statusPath = '/run/mgu-uplink/status.json';
  const componentPath = '/var/opt/mgu-uplink/current/component.json';
  const dropinDir = '/var/opt/mgu-uplink/uids.d';
  const status = readJson(statusPath);
  const component = readJson(componentPath);
  const dropins = [];
  try {
    fs.readdirSync(dropinDir).filter(name => !/^\./.test(name)).forEach(name => {
      const file = path.join(dropinDir, name);
      let content = '';
      try { content = fs.readFileSync(file, 'utf8').trim(); } catch (e) {}
      dropins.push({ name: name, uids: content.split(/[\s,]+/).filter(Boolean).slice(0, 20) });
    });
  } catch (e) {}
  const bridgeAllowed = dropins.some(x => x.uids.indexOf('12256') !== -1);
  const diagnosticsAllowed = dropins.some(x => x.uids.indexOf('12257') !== -1);
  return {
    statusFile: statInfo(statusPath),
    status: status ? { state: status.state || null, device: status.device || null, error: status.error || null, wifi: status.wifi ? { enabled: status.wifi.enabled, link: status.wifi.link, ssid: status.wifi.ssid, error: status.wifi.error } : null } : null,
    componentFile: statInfo(componentPath),
    componentVersion: component && component.version || null,
    dropinDirectory: statInfo(dropinDir),
    dropins: dropins,
    bridgeUidRegistered: bridgeAllowed,
    diagnosticsUidRegistered: diagnosticsAllowed
  };
}

function dnsServers() {
  const leases = findLeaseFiles();
  const valid = [];
  leases.forEach(item => {
    if (item.lease && item.lease.ip && Array.isArray(item.lease.dns)) {
      item.lease.dns.forEach(ip => {
        if (net.isIP(ip) && !valid.some(x => x.server === ip)) valid.push({ server: ip, leasePath: item.path, leaseSource: item.source });
      });
    }
  });
  const own = leases.find(x => x.path === OWN_LEASE && x.lease && x.lease.ip);
  const sys = leases.find(x => x.path === SYSTEM_LEASE && x.lease && x.lease.ip);
  FALLBACK_DNS.forEach(ip => {
    if (!valid.some(x => x.server === ip)) valid.push({ server: ip, leasePath: null, leaseSource: 'fallback-public-dns' });
  });
  return {
    ownLease: !!own, systemLease: !!sys,
    leaseSource: own ? 'app' : (sys ? 'system-only' : 'no-lease'),
    servers: valid.map(x => x.server), serverSources: valid, leaseFiles: leases
  };
}
async function waitForLease(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  let current = dnsServers();
  while (!current.ownLease && !current.systemLease && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    current = dnsServers();
  }
  return current;
}
function resolveHost(host, servers) {
  return new Promise(resolve => {
    if (!servers.length) return resolve({ ok: false, error: 'No DNS servers in MGU uplink lease' });
    const r = new dns.Resolver();
    try { r.setServers(servers); } catch (e) { return resolve({ ok: false, error: e.message }); }
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { r.cancel(); } catch (e) {}
      resolve({ ok: false, error: 'DNS timeout' });
    }, 12000);
    r.resolve4(host, (err, addresses) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(err ? { ok: false, error: err.code || err.message } : { ok: !!(addresses && addresses.length), addresses: addresses || [] });
    });
  });
}
function httpsGet(host, requestPath, servers, timeout) {
  return new Promise(resolve => {
    const r = new dns.Resolver();
    try { r.setServers(servers); } catch (e) { return resolve({ ok: false, error: e.message }); }
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    const req = https.get({
      hostname: host,
      path: requestPath,
      method: 'GET',
      timeout: timeout || 18000,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip, deflate'
      },
      lookup: (hostname, options, cb) => {
        const family = options && options.family ? options.family : 4;
        const fn = family === 6 ? r.resolve6 : r.resolve4;
        fn.call(r, hostname, (err, addresses) => {
          if (err || !addresses || !addresses.length) return cb(err || new Error('DNS returned no addresses'));
          const list = addresses.map(a => ({ address: a, family: family }));
          if (options && options.all) return cb(null, list);
          cb(null, list[0].address, list[0].family);
        });
      }
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) req.destroy(new Error('Compressed response too large'));
        else chunks.push(Buffer.from(chunk));
      });
      res.on('end', () => {
        const compressed = Buffer.concat(chunks);
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
        let bodyBuffer;
        try {
          if (encoding === 'gzip' || encoding === 'x-gzip' ||
              (compressed.length > 2 && compressed[0] === 0x1f && compressed[1] === 0x8b)) {
            bodyBuffer = zlib.gunzipSync(compressed);
          } else if (encoding === 'deflate') {
            try { bodyBuffer = zlib.inflateSync(compressed); }
            catch (e) { bodyBuffer = zlib.inflateRawSync(compressed); }
          } else if (!encoding || encoding === 'identity') {
            bodyBuffer = compressed;
          } else {
            return finish({ ok: false, error: 'Unsupported Content-Encoding: ' + encoding, httpStatus: res.statusCode });
          }
        } catch (e) {
          return finish({ ok: false, error: 'Decompression failed: ' + (e.code || e.message), httpStatus: res.statusCode, contentEncoding: encoding });
        }
        const body = bodyBuffer.toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (e) {}
        finish({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          httpStatus: res.statusCode,
          bytes: bodyBuffer.length,
          compressedBytes: bytes,
          contentEncoding: encoding || 'identity',
          validJson: !!parsed,
          weatherDays: parsed && Array.isArray(parsed.weather) ? parsed.weather.length : 0,
          error: res.statusCode >= 400 ? ('HTTP ' + res.statusCode + ': ' + body.slice(0, 180)) :
            (!parsed ? 'Invalid JSON: ' + body.slice(0, 180) :
              (!Array.isArray(parsed.weather) || !parsed.weather.length ? 'JSON has no usable weather[] forecast' : undefined))
        });
      });
      res.on('error', e => finish({ ok: false, error: e.code || e.message }));
    });
    req.on('error', e => finish({ ok: false, error: e.code || e.message }));
    req.on('timeout', () => { req.destroy(new Error('HTTPS timeout')); });
  });
}

function httpsProbeIp(ip, timeout) {
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    let req;
    try {
      req = https.request({
        hostname: ip, port: 443, path: '/', method: 'HEAD',
        timeout: timeout || 5000, rejectUnauthorized: false,
        headers: { 'Host': ip === '1.1.1.1' ? 'one.one.one.one' : 'dns.google', 'User-Agent': USER_AGENT }
      }, res => {
        res.resume();
        finish({ ok: true, ip: ip, httpStatus: res.statusCode });
      });
    } catch (e) { return finish({ ok: false, ip: ip, error: e.code || e.message }); }
    req.on('error', e => finish({ ok: false, ip: ip, error: e.code || e.message }));
    req.on('timeout', () => req.destroy(new Error('HTTPS IP probe timeout')));
    req.end();
  });
}
function checkApi(servers) {
  const now = Date.now();
  if (apiMemo && now - apiCheckedAt < API_MIN_INTERVAL) {
    return Promise.resolve(Object.assign({}, apiMemo, { cached: true, lastChecked: new Date(apiCheckedAt).toISOString() }));
  }
  return httpsGet(API, API_PATH, servers, 20000).then(v => {
    if (v.ok && v.weatherDays > 0) {
      apiMemo = v;
      apiCheckedAt = Date.now();
    } else {
      apiMemo = null;
      apiCheckedAt = 0;
    }
    return Object.assign({}, v, { cached: false, lastChecked: new Date().toISOString() });
  });
}
function cacheCheck() {
  const info = statInfo(CACHE);
  if (!info.exists) return result('error', 'Native Weather cache is missing', info);
  const payload = readJson(CACHE);
  if (!payload) return result('error', 'Cache is not readable JSON', info);

  const root = Array.isArray(payload) ? payload[0] : payload;
  const rootIsObject = !!root && typeof root === 'object';
  const rootKeys = rootIsObject ? Object.keys(root).slice(0, 40) : [];
  const topLevelKeys = payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 40) : [];
  const data = rootIsObject && root.data && typeof root.data === 'object' ? root.data : null;
  const days = data && data.weatherList;
  const details = Object.assign({}, info, {
    payloadType: Array.isArray(payload) ? 'array' : typeof payload,
    payloadLength: Array.isArray(payload) ? payload.length : null,
    rootIsArray: Array.isArray(payload),
    rootType: root === null ? 'null' : (Array.isArray(root) ? 'array' : typeof root),
    topLevelKeys: topLevelKeys,
    rootKeys: rootKeys,
    forecastDays: Array.isArray(days) ? days.length : 0,
    timestamp: rootIsObject ? (root.timestamp || null) : null,
    location: rootIsObject ? (root.location || null) : null,
    dataKeys: data ? Object.keys(data).slice(0, 40) : [],
    sampleWeatherKeys: Array.isArray(days) && days[0] && typeof days[0] === 'object' ? Object.keys(days[0]).slice(0, 40) : []
  });

  const valid = !!(rootIsObject && root.timestamp && root.location && data && Array.isArray(days) && days.length > 0);
  if (valid) return result('ok', 'Cache JSON and native weatherList envelope are present', details);

  // The Bridge validates the complete native payload before writing it and
  // records a successful read-back in its own status report. Prefer that
  // runtime evidence over a brittle duplicate schema check.
  const bridge = readJson(BRIDGE_REPORT);
  const write = bridge && bridge.stages && bridge.stages.cache_write;
  const writeDetails = write && write.details || {};
  const bridgeTime = bridge && bridge.lastSuccess ? Date.parse(bridge.lastSuccess) : NaN;
  const cacheTime = info.mtime ? Date.parse(info.mtime) : NaN;
  const recentSuccessfulWrite = write && write.status === 'ok' &&
    writeDetails.readBack === true &&
    (!writeDetails.path || writeDetails.path === CACHE) &&
    Number.isFinite(bridgeTime) && Number.isFinite(cacheTime) &&
    cacheTime <= bridgeTime + 60000 && bridgeTime - cacheTime <= 6 * 60 * 60 * 1000;
  if (recentSuccessfulWrite) {
    return result('ok', 'Cache JSON exists; Bridge reports a recent validated native cache write and successful read-back', Object.assign({}, details, {
      bridgeLastSuccess: bridge.lastSuccess, bridgeCacheWrite: writeDetails
    }));
  }
  return result('warning', 'JSON exists, but its envelope differs from the native Weather format and Bridge has not confirmed a recent successful cache write', Object.assign({}, details, {
    bridgeLastSuccess: bridge && bridge.lastSuccess || null, bridgeCacheWrite: writeDetails
  }));
}
function effectiveAccess(st, uid, gid, required) {
  const mode = st.mode & 0o777;
  const bits = uid === st.uid ? ((mode >> 6) & 7) : (gid === st.gid ? ((mode >> 3) & 7) : (mode & 7));
  return (bits & required) === required;
}
function bridgeCacheWriteCheck() {
  try {
    const dir = fs.statSync(WEATHER_DATA);
    const dirOK = effectiveAccess(dir, 12256, 12214, 3);
    let fileOK = true, fileInfo = null;
    try {
      const file = fs.statSync(CACHE);
      fileInfo = { uid: file.uid, gid: file.gid, mode: (file.mode & 0o777).toString(8) };
      fileOK = effectiveAccess(file, 12256, 12214, 2);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const ok = dirOK && fileOK;
    return result(ok ? 'ok' : 'error', ok ? 'Filesystem mode bits appear to allow Bridge UID 12256 / GID 12214 to replace the cache' : 'Filesystem mode bits deny Bridge UID 12256 / GID 12214 write access to the cache path', {
      directory: { uid: dir.uid, gid: dir.gid, mode: (dir.mode & 0o777).toString(8), bridgeWriteExecute: dirOK },
      cache: fileInfo,
      bridgeCanWriteExistingCache: fileOK
    });
  } catch (e) {
    return result('error', 'Cannot inspect cache directory permissions', { error: e.code || e.message });
  }
}
function bridgeCheck() {
  const p = processInfo();
  const component = readJson(path.join(BRIDGE_DIR, 'component.json'));
  if (!p.length) return result('error', 'BMW Weather Bridge process was not found', { componentInstalled: !!component, componentVersion: component && component.version || null, processes: [] });
  return result('ok', 'BMW Weather Bridge process found', { componentInstalled: !!component, componentVersion: component && component.version || null, processes: p });
}
function writeReport(report, appData) {
  try {
    const sharedReportPath = path.join(WEATHER_DATA, 'bmwweather-diagnostics.json');
    const payload = JSON.stringify(report, null, 2) + '\n';
    function atomicWrite(file, data) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, data, { mode: 0o644 });
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o644); } catch (e) {}
    }

    // Always publish the shared report first. The RHMI app reads this file
    // when its own OAP data directory cannot be discovered by the service.
    // Failure to resolve appData must never suppress the shared report.
    atomicWrite(sharedReportPath, payload);
    const sharedVerify = JSON.parse(fs.readFileSync(sharedReportPath, 'utf8'));
    if (!sharedVerify || !sharedVerify.checkedAt) throw new Error('Shared diagnostics report read-back failed');

    let appReportWritten = false;
    let appReportPath = null;
    if (appData && fs.existsSync(appData)) {
      appReportPath = path.join(appData, 'bmwweather-diagnostics.json');
      const summaryPath = path.join(appData, 'bmwweather-diagnostics.txt');
      atomicWrite(appReportPath, payload);
      const summary = [];
      summary.push('BMW Weather Diagnostics ' + report.version + ' — ' + report.checkedAt);
      summary.push('Overall: ' + report.overall);
      Object.keys(report.checks).forEach(k => { const detail = report.checks[k].details; summary.push(k + ': ' + report.checks[k].status + ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))); });
      fs.writeFileSync(summaryPath, summary.join('\n') + '\n', { mode: 0o644 });
      try { fs.chmodSync(summaryPath, 0o644); } catch (e) {}
      appReportWritten = true;
    }
    return {
      ok: true,
      bytes: fs.statSync(sharedReportPath).size,
      sharedReport: sharedReportPath,
      appReport: appReportPath,
      appReportWritten: appReportWritten,
      directory: appData || null
    };
  } catch (e) {
    return { ok: false, error: e.code || e.message };
  }
}
async function runOnce(appDataOverride) {
  const runtime = uplinkRuntimeInfo();
  let lease = dnsServers();
  if (!lease.ownLease && !lease.systemLease && runtime.status && runtime.status.state === 'searching') {
    lease = await waitForLease(8000);
  }
  const checks = {};
  checks.bridge = bridgeCheck();
  const uplinkStatus = runtime.status && runtime.status.state;
  const hasLease = lease.ownLease || lease.systemLease;
  const registered = runtime.bridgeUidRegistered || runtime.diagnosticsUidRegistered;
  const uplinkState = hasLease ? (lease.ownLease ? 'ok' : 'warning') : (uplinkStatus === 'online' ? 'warning' : 'error');
  const uplinkMessage = lease.ownLease
    ? 'Diagnostics UID lease is present'
    : lease.systemLease
      ? 'System lease is present, but Diagnostics UID lease is missing'
      : uplinkStatus === 'online'
        ? 'mgu-uplink reports online, but its lease JSON is missing or unreadable'
        : uplinkStatus
          ? 'mgu-uplink state is ' + uplinkStatus + (runtime.status && runtime.status.error ? ': ' + runtime.status.error : '') + '; no active lease JSON found'
          : 'No active lease JSON or readable mgu-uplink status found';
  checks.uplink = result(uplinkState, uplinkMessage, {
    leaseSource: lease.leaseSource, dnsServers: lease.servers,
    serverSources: lease.serverSources, leaseFiles: lease.leaseFiles,
    runtime: runtime,
    expectedUidsRegistered: { bridge12256: runtime.bridgeUidRegistered, diagnostics12257: runtime.diagnosticsUidRegistered },
    anyExpectedUidRegistered: registered
  });
  const network = await withUplinkIdentity(async function () {
    const dnsAttempts = [];
    for (let i = 0; i < lease.servers.length; i++) {
      const attempt = await resolveHost(API, [lease.servers[i]]);
      dnsAttempts.push({ server: lease.servers[i], ok: attempt.ok, addresses: attempt.addresses || [], error: attempt.error || null });
    }
    const successful = dnsAttempts.find(x => x.ok);
    const dnsResult = successful ? { ok: true, addresses: successful.addresses, server: successful.server, attempts: dnsAttempts } :
      { ok: false, error: 'wttr.in could not be resolved using lease or fallback DNS servers', attempts: dnsAttempts };
    const api = successful ? await checkApi([successful.server]) : { ok: false, error: 'Skipped: wttr.in DNS lookup failed' };
    const ipProbe = api.ok ? { ok: true, skipped: true, reason: 'wttr.in HTTPS already succeeded' } :
      await httpsProbeIp('1.1.1.1', 5000);
    const googleProbe = ipProbe.ok ? { ok: true, skipped: true } : await httpsProbeIp('8.8.8.8', 5000);
    const internet = !!(api.ok || ipProbe.ok || googleProbe.ok);
    return { dnsResult: dnsResult, api: api, ipProbe: ipProbe, googleProbe: googleProbe, internet: internet };
  });
  const dnsResult = network.dnsResult;
  checks.dns = result(dnsResult.ok ? 'ok' : 'error',
    dnsResult.ok ? 'wttr.in hostname resolved' : 'wttr.in DNS lookup failed; public DNS fallbacks were also tested', dnsResult);
  const api = network.api;
  const apiSummary = api.ok && api.weatherDays > 0
    ? 'wttr.in returned a forecast'
    : 'wttr.in failed: ' + (api.error || (api.httpStatus ? 'HTTP ' + api.httpStatus : 'no valid forecast')) +
      (api.bytes ? '; bytes=' + api.bytes : '') +
      (api.weatherDays !== undefined ? '; days=' + api.weatherDays : '');
  checks.metNorway = result(api.ok && api.weatherDays > 0 ? 'ok' : 'error', apiSummary, api);
  checks.internet = result(network.internet ? 'ok' : 'error',
    network.internet ? 'HTTPS connectivity is available independently of the MGU lease and wttr.in DNS' : 'No HTTPS connectivity detected by hostname or direct-IP probes',
    { wttrHttps: api, cloudflareIp: network.ipProbe, googleIp: network.googleProbe });

  // Keep the MGU lease state separate from actual internet reachability.
  // A missing lease remains a warning if an independent HTTPS probe succeeds.
  if (!lease.ownLease && lease.systemLease && dnsResult.ok && api.ok && api.weatherDays > 0) {
    checks.uplink.status = 'ok';
    checks.uplink.details = 'System MGU uplink lease is active; Diagnostics UID 12257 successfully resolved wttr.in and fetched a forecast. A separate per-app lease file is not required for this working route.';
  } else if (!lease.ownLease && !lease.systemLease && network.internet) {
    checks.uplink.status = 'warning';
    checks.uplink.details = 'No active MGU lease JSON was found, but independent HTTPS connectivity succeeded. Internet access is present; the lease/status registration needs separate attention.';
  }
  checks.uplink.functionalNetworkTest = network.internet ? 'passed' : 'failed';
  checks.cache = cacheCheck();
  checks.cacheWritePermission = bridgeCacheWriteCheck();
  checks.bridgeDiagnostics = (function () {
    const f = BRIDGE_REPORT;
    const bridge = readJson(f);
    if (!bridge) return result('warning', 'Bridge diagnostic report is not present or is not valid JSON', { file: f, fileInfo: statInfo(f) });
    const stages = bridge.stages || {};
    const pick = name => {
      const s = stages[name] || {};
      return {
        status: s.status || '—',
        at: s.at || null,
        message: s.message || null,
        readBack: s.readBack === true ? true : (s.readBack === false ? false : null),
        path: s.path || null,
        days: s.days || s.forecastDays || null
      };
    };
    return result(bridge.overall === 'ok' ? 'ok' : 'warning', {
      message: 'Bridge runtime report loaded',
      file: f, fileInfo: statInfo(f), version: bridge.version || null,
      startedAt: bridge.startedAt || null, updatedAt: bridge.updatedAt || null,
      lastSuccess: bridge.lastSuccess || null, lastError: bridge.lastError || null,
      overall: bridge.overall || null,
      stages: {
        config: pick('config'), cacheDirectory: pick('cache_directory'),
        uplink: pick('mgu_uplink'), dns: pick('dns'), https: pick('wttr_https'),
        forecast: pick('forecast_parse'), payload: pick('native_payload'),
        cacheWrite: pick('cache_write')
      }
    });
  })();
  const statuses = Object.keys(checks).map(k => checks[k].status);
  const overall = statuses.indexOf('error') !== -1 ? 'ERROR' : (statuses.indexOf('warning') !== -1 ? 'WARNING' : 'OK');
  const appData = appDataOverride || diagnosticsAppDataDir();
  const report = { application: 'BMW Weather Diagnostics', version: '0.3.6', checkedAt: new Date().toISOString(), uid: typeof process.getuid === 'function' ? process.getuid() : null, gid: typeof process.getgid === 'function' ? process.getgid() : null, overall: overall, checks: checks, output: appData ? { json: path.join(appData, 'bmwweather-diagnostics.json'), text: path.join(appData, 'bmwweather-diagnostics.txt') } : null };
  const saved = writeReport(report, appData);
  console.log('[BMW-WEATHER-DIAG] ' + JSON.stringify({ overall: overall, saved: saved, checks: statuses }));
}
let runBusy = false;
let pendingAppData = null;
async function run(appDataOverride) {
  if (runBusy) {
    // Never discard a manual RHMI request just because the periodic check is
    // currently running. The watcher removes the marker, so retain its exact
    // app data directory and run it as soon as the active check completes.
    if (appDataOverride) pendingAppData = appDataOverride;
    return;
  }
  runBusy = true;
  try { await runOnce(appDataOverride); }
  finally {
    runBusy = false;
    if (pendingAppData) {
      const nextAppData = pendingAppData;
      pendingAppData = null;
      setImmediate(() => run(nextAppData).catch(e => console.error('[BMW-WEATHER-DIAG] queued request failed:', e.stack || e.message)));
    }
  }
}
async function loop() {
  try { await run(); } catch (e) { console.error('[BMW-WEATHER-DIAG] fatal:', e.stack || e.message); }
  setTimeout(loop, LOOP_INTERVAL);
}
function watchRequests() {
  try {
    // The RHMI app writes the request under its own runtime UID. Do not rely
    // on a guessed OAP registry location: scan OAP data directories and use
    // the exact directory containing the request marker as the report target.
    const dirs = fs.readdirSync(OAP_ROOT).filter(name => /^oap_\d+$/.test(name));
    for (let i = 0; i < dirs.length; i++) {
      const appData = path.join(OAP_ROOT, dirs[i], 'data');
      const trigger = path.join(appData, 'bmwweather-diagnostics.request');
      if (!fs.existsSync(trigger)) continue;
      const request = readJson(trigger);
      fs.unlinkSync(trigger);
      console.log('[BMW-WEATHER-DIAG] manual request received from ' + appData + ': ' + (request && request.source || 'unknown'));
      run(appData).catch(e => console.error('[BMW-WEATHER-DIAG] request failed:', e.stack || e.message));
      return;
    }
  } catch (e) {
    console.error('[BMW-WEATHER-DIAG] request watcher:', e.code || e.message);
  }
}
setInterval(watchRequests, 1000);
loop();
