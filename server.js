const path = require('path');
const express = require('express');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory store (no database required)
// Key: iccid -> { iccid, status, plan_name, data_used_mb, data_limit_mb, updated_at }
const sims = new Map();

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

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', database: false });
});

// Verify key + return all connected SIMs and usage
app.get('/api/v1/admin/sims', requireAdminKey, (req, res) => {
  res.json({ sims: Array.from(sims.values()) });
});

// Add or update a SIM (protected by private key)
app.post('/api/v1/admin/sims', requireAdminKey, (req, res) => {
  const { iccid, status = 'active', plan_name = 'Global Data', data_used_mb = 0, data_limit_mb = 5120 } = req.body;
  if (!iccid) return res.status(400).json({ error: 'iccid is required' });

  const record = {
    iccid: String(iccid).trim(),
    status,
    plan_name,
    data_used_mb: Number(data_used_mb) || 0,
    data_limit_mb: Number(data_limit_mb) || 5120,
    updated_at: new Date().toISOString()
  };
  sims.set(record.iccid, record);
  res.status(201).json({ sim: record });
});

// Report/ingest SIM usage (from carrier webhook or device)
app.post('/webhooks/carrier-usage', (req, res) => {
  const { iccid, bytes_used, mb_used, status = 'active', plan_name = 'Global Data', data_limit_mb = 5120 } = req.body;
  if (!iccid) return res.status(400).json({ error: 'iccid is required' });

  const id = String(iccid).trim();
  const addedMb = mb_used !== undefined
    ? Number(mb_used)
    : Math.max(1, Math.ceil((Number(bytes_used) || 0) / (1024 * 1024)));

  const existing = sims.get(id) || {
    iccid: id,
    status,
    plan_name,
    data_used_mb: 0,
    data_limit_mb: Number(data_limit_mb) || 5120,
    updated_at: new Date().toISOString()
  };

  existing.data_used_mb += addedMb;
  existing.status = existing.data_used_mb >= existing.data_limit_mb ? 'suspended' : status;
  existing.updated_at = new Date().toISOString();

  sims.set(id, existing);
  res.status(200).json({ ok: true, sim: existing });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`SIM Data Server (no-DB) running on port ${PORT}`));
