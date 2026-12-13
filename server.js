require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const { Pool } = require('pg');
const { createClient } = require('redis');

const app = express();
app.use(helmet({ contentSecurityPolicy: false })); // Allows inline script in index.html
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

const redis = createClient({ url: process.env.REDIS_URL });
redis.on('error', (err) => console.error('Redis Error:', err));
redis.connect();

// Private Key Authentication Middleware
function requireAdminKey(req, res, next) {
  const providedKey = req.headers['x-admin-key'] || '';
  const expectedKey = process.env.ADMIN_PRIVATE_KEY || 'pj7hyps1m';

  const a = Buffer.from(providedKey);
  const b = Buffer.from(expectedKey);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid private key' });
  }
  next();
}

// Health Check
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

// Protected Admin Endpoint: List all SIMs & live data usage
app.get('/api/v1/admin/sims', requireAdminKey, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        s.iccid,
        s.eid,
        s.status,
        p.name AS plan_name,
        p.region_code,
        COALESCE(a.data_used_mb, 0) AS db_used_mb,
        COALESCE(p.data_limit_mb, 0) AS data_limit_mb,
        a.expires_at
      FROM sim_cards s
      LEFT JOIN active_subscriptions a ON s.iccid = a.iccid AND a.is_active = TRUE
      LEFT JOIN data_plans p ON a.plan_id = p.id
      ORDER BY s.status ASC, s.created_at DESC
    `);

    // Overlay real-time Redis counters onto PostgreSQL records
    const sims = await Promise.all(
      result.rows.map(async (sim) => {
        const liveUsage = await redis.get(`usage:${sim.iccid}`);
        const usedMb = liveUsage !== null ? parseInt(liveUsage, 10) : Number(sim.db_used_mb);
        return {
          ...sim,
          data_used_mb: usedMb,
          data_limit_mb: Number(sim.data_limit_mb)
        };
      })
    );

    res.json({ sims });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load SIM telemetry' });
  }
});

// Telecom Carrier Usage Webhook
app.post('/webhooks/carrier-usage', async (req, res) => {
  const { iccid, bytes_used } = req.body;
  const mbUsed = Math.ceil(bytes_used / (1024 * 1024));

  try {
    const totalUsedMb = await redis.incrBy(`usage:${iccid}`, mbUsed);

    const subRes = await pool.query(
      `UPDATE active_subscriptions a
       SET data_used_mb = $1
       FROM data_plans p
       WHERE a.plan_id = p.id AND a.iccid = $2 AND a.is_active = TRUE
       RETURNING a.id, p.data_limit_mb`,
      [totalUsedMb, iccid]
    );

    if (subRes.rows.length > 0 && totalUsedMb >= subRes.rows[0].data_limit_mb) {
      await pool.query('UPDATE sim_cards SET status = $1 WHERE iccid = $2', ['suspended', iccid]);
      await pool.query('UPDATE active_subscriptions SET is_active = FALSE WHERE id = $1', [subRes.rows[0].id]);
    }

    res.sendStatus(200);
  } catch (err) {
    res.status(500).send('Webhook processing failed');
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`SIM Data Server running on port ${PORT}`));
