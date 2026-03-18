// api/server.js — NetPulse API
// Conecta ao Zabbix existente via JSON-RPC e serve dados ao frontend

const express = require('express');
const cors    = require('cors');

const app  = express();
const PORT = process.env.PORT || 3000;
const ZABBIX_URL  = process.env.ZABBIX_URL;
const ZABBIX_USER = process.env.ZABBIX_USER;
const ZABBIX_PASS = process.env.ZABBIX_PASSWORD;
const POLL_MS     = parseInt(process.env.POLL_INTERVAL || '30000');

if (!ZABBIX_URL || !ZABBIX_USER || !ZABBIX_PASS) {
  console.error('❌ ZABBIX_URL, ZABBIX_USER e ZABBIX_PASSWORD são obrigatórios no .env');
  process.exit(1);
}

app.use(cors());
app.use(express.json());

// ─── Zabbix JSON-RPC helper ──────────────────────────────────────
let authToken = null;
let reqId = 1;

async function zbx(method, params = {}) {
  const body = {
    jsonrpc: '2.0',
    method,
    params,
    id: reqId++,
    ...(authToken && method !== 'user.login' ? { auth: authToken } : {}),
  };

  const res = await fetch(ZABBIX_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error(`HTTP ${res.status} ao chamar Zabbix`);

  const data = await res.json();
  if (data.error) throw new Error(data.error.data || data.error.message);
  return data.result;
}

async function login() {
  // Tenta Zabbix 6.4+ (username), se falhar usa parâmetro antigo (user)
  try {
    authToken = await zbx('user.login', { username: ZABBIX_USER, password: ZABBIX_PASS });
  } catch (e) {
    if (/unexpected parameter/i.test(e.message)) {
      authToken = await zbx('user.login', { user: ZABBIX_USER, password: ZABBIX_PASS });
    } else throw e;
  }
  console.log('✅ Autenticado no Zabbix:', ZABBIX_URL);
}

// ─── Cache ───────────────────────────────────────────────────────
let cache = { nodes: [], metrics: {}, alerts: [], updatedAt: null };

async function fetchData() {
  try {
    if (!authToken) await login();

    // 1. Hosts
    const hosts = await zbx('host.get', {
      output: ['hostid', 'host', 'name', 'status'],
      selectInterfaces: ['ip', 'main'],
      selectGroups: ['name'],
      limit: 500,
    });

    // 2. Problemas ativos
    const problems = await zbx('problem.get', {
      output: ['eventid', 'name', 'severity', 'clock'],
      recent: true,
      limit: 30,
      sortfield: 'eventid',
      sortorder: 'DESC',
    });

    // 3. Últimos valores de métricas por host
    const hostIds = hosts.map(h => h.hostid);
    const items = await zbx('item.get', {
      output: ['hostid', 'key_', 'lastvalue'],
      hostids: hostIds,
      filter: {
        key_: [
          'system.cpu.util',
          'icmpping',
          'icmppingsec',
          'net.if.in[,bytes]',
          'net.if.out[,bytes]',
        ],
      },
      monitored: true,
    });

    // Indexa items por host
    const itemMap = {};
    items.forEach(i => {
      if (!itemMap[i.hostid]) itemMap[i.hostid] = {};
      itemMap[i.hostid][i.key_] = parseFloat(i.lastvalue) || 0;
    });

    // 4. Monta nós
    const nodes = hosts.map(h => {
      const iface  = (h.interfaces || []).find(i => i.main === '1') || {};
      const m      = itemMap[h.hostid] || {};
      const online = h.status === '0' && (m['icmpping'] === undefined || m['icmpping'] !== 0);
      const ping   = m['icmppingsec'] != null ? Math.round(m['icmppingsec'] * 1000) : null;
      const cpu    = m['system.cpu.util'] || null;
      const bw     = ((m['net.if.in[,bytes]'] || 0) + (m['net.if.out[,bytes]'] || 0)) / 1e9;

      // Tipo pelo grupo
      const groups = (h.groups || []).map(g => g.name.toLowerCase());
      let type = 'device';
      if (groups.some(g => /router|gateway|firewall|fw/.test(g))) type = 'router';
      else if (groups.some(g => /switch/.test(g)))                 type = 'switch';
      else if (groups.some(g => /server|linux|windows|unix/.test(g))) type = 'server';

      return {
        id:     h.hostid,
        label:  h.name,
        ip:     iface.ip || '—',
        type,
        status: online ? 'online' : 'offline',
        ping,
        cpu,
        bw: Math.round(bw * 10000) / 10000,
      };
    });

    // 5. Alertas
    const SEV_EMOJI = ['⚪','🔵','🟡','🟠','🔴','💀'];
    const alerts = problems.map(p => ({
      icon: SEV_EMOJI[p.severity] || '⚪',
      msg:  p.name,
      time: new Date(parseInt(p.clock) * 1000).toLocaleTimeString('pt-BR'),
      sev:  parseInt(p.severity),
    }));

    // 6. Métricas globais
    const online  = nodes.filter(n => n.status === 'online');
    const cpuList = nodes.filter(n => n.cpu != null).map(n => n.cpu);
    const latList = nodes.filter(n => n.ping != null).map(n => n.ping);

    cache = {
      nodes,
      metrics: {
        total:        nodes.length,
        online:       online.length,
        offline:      nodes.length - online.length,
        traffic_gbps: Math.round(nodes.reduce((a, n) => a + (n.bw || 0), 0) * 1000) / 1000,
        avg_cpu:      cpuList.length ? Math.round(cpuList.reduce((a,b) => a+b,0) / cpuList.length) : null,
        avg_latency:  latList.length ? Math.round(latList.reduce((a,b) => a+b,0) / latList.length) : null,
      },
      alerts,
      updatedAt: new Date().toISOString(),
    };

    console.log(`🔄 [${new Date().toLocaleTimeString('pt-BR')}] ${nodes.length} hosts | ${online.length} online | ${alerts.length} alertas`);

  } catch (err) {
    console.error('❌ Erro:', err.message);
    // Força re-login se sessão expirou
    if (/session|authoris|login/i.test(err.message)) authToken = null;
  }
}

// ─── Endpoints ───────────────────────────────────────────────────
app.get('/api/topology', (_req, res) => res.json(cache));
app.get('/api/nodes',    (_req, res) => res.json(cache.nodes));
app.get('/api/metrics',  (_req, res) => res.json(cache.metrics));
app.get('/api/alerts',   (_req, res) => res.json(cache.alerts));
app.get('/api/health',   (_req, res) => res.json({ ok: true, zabbix: !!authToken, updatedAt: cache.updatedAt }));

// SSE — push ao vivo para o frontend
app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
  });
  res.flushHeaders();

  const send = () => res.write(`data: ${JSON.stringify(cache)}\n\n`);
  send();

  const iv = setInterval(send, POLL_MS);
  req.on('close', () => clearInterval(iv));
});

// ─── Boot ────────────────────────────────────────────────────────
(async () => {
  console.log(`🌐 Zabbix: ${ZABBIX_URL}`);
  try {
    await login();
    await fetchData();
  } catch (e) {
    console.warn('⚠️  Não foi possível conectar no boot:', e.message);
  }
  setInterval(fetchData, POLL_MS);
  app.listen(PORT, '0.0.0.0', () =>
    console.log(`🚀 NetPulse API em http://0.0.0.0:${PORT}`)
  );
})();
