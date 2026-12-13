const path = require('path');
const crypto = require('crypto');
const express = require('express');

const app = express();
app.use(express.json());

// Enable CORS for browser and edge-server requests
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-admin-key');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

const FREE_HELPER_YEARLY_CALLS = 5;

// In-memory stores (zero database required)
// 1. Render Data Centers: id -> { id, name, region, gateway_url, gateway_host, status, created_at }
const dataCenters = new Map([
  [
    'rndr-dc-fra',
    {
      id: 'rndr-dc-fra',
      name: 'Render EU Data Center',
      region: 'eu-central',
      gateway_url: 'https://usudata-data.onrender.com',
      gateway_host: 'usudata-data.onrender.com',
      status: 'online',
      created_at: new Date().toISOString()
    }
  ],
  [
    'rndr-dc-sgp',
    {
      id: 'rndr-dc-sgp',
      name: 'Render Asia Singapore Data Center',
      region: 'ap-southeast',
      gateway_url: 'https://usudata-data-asia1.onrender.com',
      gateway_host: 'usudata-data-asia1.onrender.com',
      status: 'online',
      created_at: new Date().toISOString()
    }
  ]
]);

// 2. SIMs: iccid -> SIM record
const sims = new Map();

function getCurrentYear() {
  return new Date().getUTCFullYear();
}

function getExpectedKey() {
  return String(process.env.ADMIN_PRIVATE_KEY || 'pj7hyps1m').trim();
}

function requireAdminKey(req, res, next) {
  const provided = String(req.headers['x-admin-key'] || '').trim();
  const expected = getExpectedKey();
  if (!provided || provided !== expected) {
    return res.status(401).json({ error: 'Invalid private key' });
  }
  next();
}

function generateAccessToken(iccid) {
  return (
    'rndr_' +
    crypto
      .createHash('sha256')
      .update(`${iccid}:${Date.now()}:${Math.random()}`)
      .digest('hex')
      .slice(0, 24)
  );
}

function syncYearlyCallQuota(sim) {
  const year = getCurrentYear();
  if (sim.call_quota_year !== year) {
    sim.call_quota_year = year;
    sim.free_calls_used = 0;
  }
  const limit = sim.tier === 'free_helper' ? FREE_HELPER_YEARLY_CALLS : 999999;
  sim.free_calls_limit = limit;
  sim.free_calls_remaining =
    sim.tier === 'free_helper' ? Math.max(0, limit - sim.free_calls_used) : null;
  return sim;
}

function pickDataCenter(requestedDcId) {
  if (requestedDcId) {
    const key = String(requestedDcId).trim();
    if (dataCenters.has(key)) return dataCenters.get(key);
    const byRegionOrHost = Array.from(dataCenters.values()).find(
      (dc) => dc.region === key || dc.gateway_host === key || dc.gateway_url === key
    );
    if (byRegionOrHost) return byRegionOrHost;
  }
  const online = Array.from(dataCenters.values()).filter((dc) => dc.status === 'online');
  return online[0] || Array.from(dataCenters.values())[0] || null;
}

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    database: false,
    expired_sims_supported: true,
    data_centers: dataCenters.size,
    connected_sims: sims.size
  });
});

// Public list of active Render Data Centers
app.get('/api/v1/datacenters', (req, res) => {
  res.json({
    data_centers: Array.from(dataCenters.values()).filter((dc) => dc.status === 'online')
  });
});

// ---------------------------------------------------------
// 1. FREE 0.5 Mbps SIM HELPER + 5 FREE CALLS / YEAR (Works on Expired SIMs)
// ---------------------------------------------------------
app.post('/api/v1/sim/helper/free', (req, res) => {
  const { iccid, device_name = 'SIM Device', data_center_id, sim_state = 'expired' } = req.body;
  if (!iccid || String(iccid).trim().length < 5) {
    return res.status(400).json({ error: 'Valid SIM ICCID is required' });
  }

  const dc = pickDataCenter(data_center_id);
  if (!dc) {
    return res.status(503).json({ error: 'No Render data center available' });
  }

  const id = String(iccid).trim();
  const normalizedSimState =
    String(sim_state).trim().toLowerCase() === 'active' ? 'active' : 'expired';
  const existing = sims.get(id);
  const year = getCurrentYear();

  const record = existing
    ? syncYearlyCallQuota({
        ...existing,
        device_name: String(device_name).trim() || existing.device_name,
        sim_state: normalizedSimState,
        status: 'connected',
        tier: 'free_helper',
        speed_limit_kbps: 500,
        speed_label: '0.5 Mbps (Free Helper)',
        data_center_id: dc.id,
        data_center_name: dc.name,
        data_center_region: dc.region,
        data_center_url: dc.gateway_url,
        last_seen: new Date().toISOString()
      })
    : syncYearlyCallQuota({
        iccid: id,
        device_name: String(device_name).trim(),
        access_token: generateAccessToken(id),
        sim_state: normalizedSimState,
        status: 'connected',
        tier: 'free_helper',
        speed_limit_kbps: 500,
        speed_label: '0.5 Mbps (Free Helper)',
        data_used_mb: 0,
        call_quota_year: year,
        free_calls_used: 0,
        free_calls_limit: FREE_HELPER_YEARLY_CALLS,
        free_calls_remaining: FREE_HELPER_YEARLY_CALLS,
        apn: 'render.global.helper',
        data_center_id: dc.id,
        data_center_name: dc.name,
        data_center_region: dc.region,
        data_center_url: dc.gateway_url,
        connected_at: new Date().toISOString(),
        last_seen: new Date().toISOString()
      });

  sims.set(id, record);

  res.status(200).json({
    granted: true,
    expired_sim_allowed: true,
    sim_state: record.sim_state,
    message:
      record.sim_state === 'expired'
        ? 'Expired SIM registered with 0.5 Mbps Helper + 5 yearly online calls'
        : 'Free 0.5 Mbps SIM Helper + 5 yearly online calls activated',
    config: {
      iccid: record.iccid,
      access_token: record.access_token,
      sim_state: record.sim_state,
      apn: record.apn,
      speed_limit_kbps: record.speed_limit_kbps,
      speed_label: record.speed_label,
      data_center: {
        id: dc.id,
        name: dc.name,
        region: dc.region,
        gateway_url: dc.gateway_url,
        gateway_host: dc.gateway_host
      },
      online_calls: {
        year: record.call_quota_year,
        used: record.free_calls_used,
        limit: record.free_calls_limit,
        remaining: record.free_calls_remaining
      }
    }
  });
});

// ---------------------------------------------------------
// 2. PLACE AN ONLINE CALL ON A SIM (Uses 1 of 5 free yearly calls)
// ---------------------------------------------------------
app.post('/api/v1/sim/call', (req, res) => {
  const { iccid, access_token, destination = 'Online Call' } = req.body;
  if (!iccid) return res.status(400).json({ error: 'iccid is required' });

  const id = String(iccid).trim();
  const sim = sims.get(id);
  if (!sim || sim.status === 'disconnected') {
    return res.status(403).json({ error: 'SIM is disconnected from Render server' });
  }
  if (access_token && sim.access_token !== String(access_token).trim()) {
    return res.status(401).json({ error: 'Invalid SIM access token' });
  }

  syncYearlyCallQuota(sim);

  if (sim.tier === 'free_helper') {
    if (sim.free_calls_used >= FREE_HELPER_YEARLY_CALLS) {
      return res.status(429).json({
        allowed: false,
        error: `Yearly free call limit reached (${FREE_HELPER_YEARLY_CALLS}/${FREE_HELPER_YEARLY_CALLS} used for ${sim.call_quota_year})`,
        online_calls: {
          year: sim.call_quota_year,
          used: sim.free_calls_used,
          limit: FREE_HELPER_YEARLY_CALLS,
          remaining: 0
        }
      });
    }
    sim.free_calls_used += 1;
    syncYearlyCallQuota(sim);
  }

  sim.last_seen = new Date().toISOString();
  sims.set(id, sim);

  res.status(200).json({
    allowed: true,
    call_id: 'call_' + crypto.randomBytes(6).toString('hex'),
    sim_state: sim.sim_state || 'expired',
    destination,
    data_center: sim.data_center_name,
    data_center_url: sim.data_center_url,
    online_calls: {
      year: sim.call_quota_year,
      used: sim.free_calls_used,
      limit: sim.free_calls_limit,
      remaining: sim.free_calls_remaining
    }
  });
});

// ---------------------------------------------------------
// 3. SIM HEARTBEAT / USAGE TELEMETRY
// ---------------------------------------------------------
app.post('/webhooks/carrier-usage', (req, res) => {
  const { iccid, bytes_used, mb_used } = req.body;
  if (!iccid) return res.status(400).json({ error: 'iccid is required' });

  const id = String(iccid).trim();
  const sim = sims.get(id);
  if (!sim) return res.status(404).json({ error: 'SIM not authorized on this Render server' });

  const addedMb =
    mb_used !== undefined
      ? Number(mb_used)
      : Math.max(0.1, Number(((Number(bytes_used) || 0) / (1024 * 1024)).toFixed(2)));

  sim.data_used_mb = Number((sim.data_used_mb + addedMb).toFixed(2));
  sim.last_seen = new Date().toISOString();
  syncYearlyCallQuota(sim);

  sims.set(id, sim);
  res.json({
    ok: true,
    iccid: id,
    sim_state: sim.sim_state,
    speed_limit_kbps: sim.speed_limit_kbps,
    data_used_mb: sim.data_used_mb
  });
});

// ---------------------------------------------------------
// 4. PRIVATE ADMIN ENDPOINTS (Requires key: pj7hyps1m)
// ---------------------------------------------------------
app.get('/api/v1/admin/overview', requireAdminKey, (req, res) => {
  const syncedSims = Array.from(sims.values()).map((s) => syncYearlyCallQuota({ ...s }));
  res.json({
    data_centers: Array.from(dataCenters.values()),
    sims: syncedSims
  });
});

app.post('/api/v1/admin/datacenters', requireAdminKey, (req, res) => {
  const { id, name, region, gateway_url, gateway_host, status = 'online' } = req.body;
  if (!name || !region) {
    return res.status(400).json({ error: 'Data center name and region are required' });
  }

  const slug =
    String(id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-') ||
    'rndr-dc-' + crypto.randomBytes(3).toString('hex');

  const rawUrl = String(gateway_url || '').trim();
  const cleanHost = String(gateway_host || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const host =
    cleanHost ||
    (rawUrl ? rawUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : `${slug}.onrender.com`);
  const url = rawUrl ? rawUrl.replace(/\/+$/, '') : `https://${host}`;

  const dc = {
    id: slug,
    name: String(name).trim(),
    region: String(region).trim(),
    gateway_url: url,
    gateway_host: host,
    status: status === 'offline' ? 'offline' : 'online',
    created_at: new Date().toISOString()
  };

  dataCenters.set(dc.id, dc);
  res.status(201).json({ data_center: dc });
});

app.delete('/api/v1/admin/datacenters/:id', requireAdminKey, (req, res) => {
  const dcId = String(req.params.id).trim();
  if (!dataCenters.has(dcId)) return res.status(404).json({ error: 'Data center not found' });
  dataCenters.delete(dcId);
  res.json({ deleted: dcId });
});

app.post('/api/v1/admin/sims', requireAdminKey, (req, res) => {
  const {
    iccid,
    device_name = 'Authorized SIM',
    tier = 'free_helper',
    sim_state = 'expired',
    data_center_id
  } = req.body;
  if (!iccid) return res.status(400).json({ error: 'iccid is required' });

  const dc = pickDataCenter(data_center_id);
  const id = String(iccid).trim();
  const isHelper = tier === 'free_helper';
  const prev = sims.get(id);

  const record = syncYearlyCallQuota({
    iccid: id,
    device_name,
    access_token: prev?.access_token || generateAccessToken(id),
    sim_state: String(sim_state).trim().toLowerCase() === 'active' ? 'active' : 'expired',
    status: 'connected',
    tier: isHelper ? 'free_helper' : 'full_speed',
    speed_limit_kbps: isHelper ? 500 : 0,
    speed_label: isHelper ? '0.5 Mbps (Free Helper)' : 'Unlimited Full Speed',
    data_used_mb: prev?.data_used_mb || 0,
    call_quota_year: prev?.call_quota_year || getCurrentYear(),
    free_calls_used: prev?.free_calls_used || 0,
    apn: isHelper ? 'render.global.helper' : 'render.global.pro',
    data_center_id: dc ? dc.id : 'unassigned',
    data_center_name: dc ? dc.name : 'Unassigned',
    data_center_region: dc ? dc.region : '',
    data_center_url: dc ? dc.gateway_url : '',
    connected_at: prev?.connected_at || new Date().toISOString(),
    last_seen: new Date().toISOString()
  });

  sims.set(id, record);
  res.status(201).json({ sim: record });
});

app.patch('/api/v1/admin/sims/:iccid', requireAdminKey, (req, res) => {
  const id = String(req.params.iccid).trim();
  const sim = sims.get(id);
  if (!sim) return res.status(404).json({ error: 'SIM not found' });

  syncYearlyCallQuota(sim);
  const { action } = req.body;

  if (action === 'helper_500k') {
    sim.tier = 'free_helper';
    sim.speed_limit_kbps = 500;
    sim.speed_label = '0.5 Mbps (Free Helper)';
    sim.status = 'connected';
  } else if (action === 'full_speed') {
    sim.tier = 'full_speed';
    sim.speed_limit_kbps = 0;
    sim.speed_label = 'Unlimited Full Speed';
    sim.status = 'connected';
  } else if (action === 'mark_expired') {
    sim.sim_state = 'expired';
  } else if (action === 'reset_calls') {
    sim.free_calls_used = 0;
    sim.call_quota_year = getCurrentYear();
  } else if (action === 'disconnect') {
    sim.status = 'disconnected';
  }

  syncYearlyCallQuota(sim);
  sim.last_seen = new Date().toISOString();
  sims.set(id, sim);
  res.json({ sim });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Main SIM Server (usudata) running on port ${PORT}`));
