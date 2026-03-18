// api/server.js — NetPulse API v2
const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;
const ZABBIX_URL  = process.env.ZABBIX_URL;
const ZABBIX_USER = process.env.ZABBIX_USER;
const ZABBIX_PASS = process.env.ZABBIX_PASSWORD;
const POLL_MS     = parseInt(process.env.POLL_INTERVAL || '30000');
const TOPO_FILE   = path.join('/data', 'topology.json');

if (!ZABBIX_URL || !ZABBIX_USER || !ZABBIX_PASS) {
  console.error('❌ ZABBIX_URL, ZABBIX_USER e ZABBIX_PASSWORD são obrigatórios no .env');
  process.exit(1);
}

app.use(cors());
app.use(express.json({ limit: '2mb' }));

// ─── Topologia persistida em disco ──────────────────────────────
function loadTopo() {
  try {
    if (fs.existsSync(TOPO_FILE)) return JSON.parse(fs.readFileSync(TOPO_FILE, 'utf8'));
  } catch (e) { console.warn('⚠️  Erro ao ler topology.json:', e.message); }
  return { nodes: {}, edges: [], edgeIdSeq: 1 };
}
function saveTopo(data) {
  try {
    fs.mkdirSync(path.dirname(TOPO_FILE), { recursive: true });
    fs.writeFileSync(TOPO_FILE, JSON.stringify(data, null, 2));
    return true;
  } catch (e) { console.error('❌ Erro ao salvar topology.json:', e.message); return false; }
}
app.get('/api/topo',  (_req, res) => res.json(loadTopo()));
app.post('/api/topo', (req, res) => {
  const ok = saveTopo(req.body);
  res.json({ ok, savedAt: new Date().toISOString() });
});

// ─── Zabbix JSON-RPC ─────────────────────────────────────────────
let authToken = null, reqId = 1;

async function zbx(method, params = {}) {
  const body = {
    jsonrpc: '2.0', method, params, id: reqId++,
    ...(authToken && method !== 'user.login' ? { auth: authToken } : {}),
  };
  const res = await fetch(ZABBIX_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.data || data.error.message);
  return data.result;
}

async function login() {
  try {
    authToken = await zbx('user.login', { username: ZABBIX_USER, password: ZABBIX_PASS });
  } catch (e) {
    if (/unexpected parameter/i.test(e.message))
      authToken = await zbx('user.login', { user: ZABBIX_USER, password: ZABBIX_PASS });
    else throw e;
  }
  console.log('✅ Autenticado no Zabbix:', ZABBIX_URL);
}

// ─── Cache ────────────────────────────────────────────────────────
let cache = { nodes: [], metrics: {}, alerts: [], ifaceStatus: {}, updatedAt: null };

async function fetchData() {
  try {
    if (!authToken) await login();

    const hosts = await zbx('host.get', {
      output: ['hostid', 'host', 'name', 'status'],
      selectInterfaces: ['ip', 'main'],
      selectGroups: ['name'],
      limit: 500,
    });

    const problems = await zbx('problem.get', {
      output: ['eventid', 'name', 'severity', 'clock'],
      recent: true, limit: 30, sortfield: 'eventid', sortorder: 'DESC',
    });

    const hostIds = hosts.map(h => h.hostid);

    // Métricas básicas
    const items = await zbx('item.get', {
      output: ['hostid', 'key_', 'lastvalue'],
      hostids: hostIds,
      filter: { key_: ['system.cpu.util','icmpping','icmppingsec','net.if.in[,bytes]','net.if.out[,bytes]'] },
      monitored: true,
    });
    const itemMap = {};
    items.forEach(i => {
      if (!itemMap[i.hostid]) itemMap[i.hostid] = {};
      itemMap[i.hostid][i.key_] = parseFloat(i.lastvalue) || 0;
    });

    // ── Status de interfaces por host ─────────────────────────────
    // Padrão Zabbix: key_ = net.if.oper[ifname], valor 1=up 2=down
    // SNMP Fortigate/outros: ifOperStatus[{#SNMPINDEX}] também 1=up 2=down
    let ifaceStatusMap = {}; // { hostid: { ifaceName: 'up'|'down'|'unknown' } }
    let ifaceNamesMap  = {}; // { hostid: Set(ifaceNames) }

    try {
      // Busca SOMENTE itens de Operational status:
      // 1. Agente Zabbix: key_ = net.if.oper[ifname]  → valor 1=up, 2=down
      // 2. SNMP (Fortigate, switches): name contém "Operational status"
      //    key_ = ifOperStatus[N] mas name = "Interface port1(LAN): Operational status"

      // Busca 1: net.if.oper[*] — agente Linux/Windows
      const operItems = await zbx('item.get', {
        output: ['hostid', 'key_', 'lastvalue'],
        hostids: hostIds,
        monitored: true,
        limit: 5000,
        search: { key_: 'net.if.oper[' },
      });

      // Busca 2: SNMP — filtra pelo nome do item "Operational status"
      const snmpOperItems = await zbx('item.get', {
        output: ['hostid', 'key_', 'lastvalue', 'name'],
        hostids: hostIds,
        monitored: true,
        limit: 5000,
        search: { name: 'Operational status' },
      });

      // Processa agente: net.if.oper[eth0] → { eth0: 'up'|'down' }
      operItems.forEach(i => {
        if (!ifaceNamesMap[i.hostid]) ifaceNamesMap[i.hostid] = new Set();
        if (!ifaceStatusMap[i.hostid]) ifaceStatusMap[i.hostid] = {};
        const m = i.key_.match(/\[([^\],]+)/);
        if (!m) return;
        const ifname = m[1];
        ifaceNamesMap[i.hostid].add(ifname);
        const val = parseFloat(i.lastvalue);
        ifaceStatusMap[i.hostid][ifname] = val === 1 ? 'up' : val === 2 ? 'down' : 'unknown';
      });

      // Processa SNMP: extrai nome da interface do campo name
      // ex: "Interface port1(LAN): Operational status" → ifname = "port1"
      // ex: "Interface internal(): Operational status" → ifname = "internal"
      snmpOperItems.forEach(i => {
        if (!ifaceNamesMap[i.hostid]) ifaceNamesMap[i.hostid] = new Set();
        if (!ifaceStatusMap[i.hostid]) ifaceStatusMap[i.hostid] = {};

        // Extrai nome da interface do name: "Interface PORT(DESC): Operational status"
        const nm = (i.name || '').match(/Interface\s+([^\s(:]+)/);
        if (!nm) return;
        const ifname = nm[1].trim();
        ifaceNamesMap[i.hostid].add(ifname);

        const val = parseFloat(i.lastvalue);
        const status = val === 1 ? 'up' : val === 2 ? 'down' : 'unknown';

        // Pior estado vence: down sobrescreve qualquer coisa
        const cur = ifaceStatusMap[i.hostid][ifname];
        if (!cur || cur === 'unknown' || status === 'down') {
          ifaceStatusMap[i.hostid][ifname] = status;
        }
      });

      const total = operItems.length + snmpOperItems.length;
      console.log(`  ↳ ${total} itens de Operational status coletados`);

    } catch(e) {
      console.warn('⚠️  Erro ao buscar status de interfaces:', e.message);
    }

    // Monta nós
    const nodes = hosts.map(h => {
      const iface  = (h.interfaces || []).find(i => i.main === '1') || {};
      const m      = itemMap[h.hostid] || {};
      const online = h.status === '0' && (m['icmpping'] === undefined || m['icmpping'] !== 0);
      const ping   = m['icmppingsec'] != null ? Math.round(m['icmppingsec'] * 1000) : null;
      const cpu    = m['system.cpu.util'] || null;
      const bw     = ((m['net.if.in[,bytes]'] || 0) + (m['net.if.out[,bytes]'] || 0)) / 1e9;
      const groups = (h.groups || []).map(g => g.name.toLowerCase());
      let type = 'device';
      if (groups.some(g => /router|gateway/.test(g)))                type = 'router';
      else if (groups.some(g => /firewall|fw/.test(g)))              type = 'firewall';
      else if (groups.some(g => /switch/.test(g)))                   type = 'switch';
      else if (groups.some(g => /server|linux|windows|unix/.test(g))) type = 'server';
      else if (groups.some(g => /cloud|isp/.test(g)))                type = 'cloud';

      return {
        id: h.hostid, label: h.name, ip: iface.ip || '—', type,
        status: online ? 'online' : 'offline',
        ping, cpu, bw: Math.round(bw * 10000) / 10000,
        groups: (h.groups || []).map(g => g.name),
        interfaces: Array.from(ifaceNamesMap[h.hostid] || []),
        ifaceStatus: ifaceStatusMap[h.hostid] || {},
      };
    });

    const SEV_EMOJI = ['⚪','🔵','🟡','🟠','🔴','💀'];
    const alerts = problems.map(p => ({
      icon: SEV_EMOJI[p.severity] || '⚪', msg: p.name,
      time: new Date(parseInt(p.clock) * 1000).toLocaleTimeString('pt-BR'),
      sev: parseInt(p.severity),
    }));

    const online  = nodes.filter(n => n.status === 'online');
    const cpuList = nodes.filter(n => n.cpu != null).map(n => n.cpu);
    const latList = nodes.filter(n => n.ping != null).map(n => n.ping);

    cache = {
      nodes, alerts, updatedAt: new Date().toISOString(),
      metrics: {
        total: nodes.length, online: online.length, offline: nodes.length - online.length,
        traffic_gbps: Math.round(nodes.reduce((a,n) => a+(n.bw||0),0)*1000)/1000,
        avg_cpu:      cpuList.length ? Math.round(cpuList.reduce((a,b)=>a+b,0)/cpuList.length) : null,
        avg_latency:  latList.length ? Math.round(latList.reduce((a,b)=>a+b,0)/latList.length) : null,
      },
    };

    console.log(`🔄 [${new Date().toLocaleTimeString('pt-BR')}] ${nodes.length} hosts | ${online.length} online | ${alerts.length} alertas`);
  } catch (err) {
    console.error('❌ Erro:', err.message);
    if (/session|authoris|login/i.test(err.message)) authToken = null;
  }
}

// ─── Endpoints ───────────────────────────────────────────────────
app.get('/api/topology', (_req, res) => res.json(cache));
app.get('/api/nodes',    (_req, res) => res.json(cache.nodes));
app.get('/api/metrics',  (_req, res) => res.json(cache.metrics));
app.get('/api/alerts',   (_req, res) => res.json(cache.alerts));
app.get('/api/health',   (_req, res) => res.json({ ok: true, zabbix: !!authToken, updatedAt: cache.updatedAt }));

app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
  res.flushHeaders();
  const send = () => res.write(`data: ${JSON.stringify(cache)}\n\n`);
  send();
  const iv = setInterval(send, POLL_MS);
  req.on('close', () => clearInterval(iv));
});

(async () => {
  console.log(`🌐 Zabbix: ${ZABBIX_URL}`);
  try { await login(); await fetchData(); }
  catch (e) { console.warn('⚠️  Não foi possível conectar no boot:', e.message); }
  setInterval(fetchData, POLL_MS);
  app.listen(PORT, '0.0.0.0', () => console.log(`🚀 NetPulse API em http://0.0.0.0:${PORT}`));
})();
