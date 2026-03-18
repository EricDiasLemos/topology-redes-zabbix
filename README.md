# 🖥️ NetPulse — Como Acessar a Aplicação

## 🌐 Acesso via Navegador

Com os containers rodando (`docker compose up -d`), abra o navegador e acesse:

```
http://IP_DA_MAQUINA
```

> Substitua `IP_DA_MAQUINA` pelo IP do computador ou servidor onde você rodou o `docker compose up`.

---

## 🔍 Como descobrir o IP da sua máquina

### Windows (PowerShell)
```powershell
ipconfig
```
Procure por **IPv4** na interface de rede ativa (ex: `192.168.1.100`).

### Linux / Mac
```bash
ip a
# ou
hostname -I
```

---

## 💻 Exemplos de acesso

| Situação | URL |
|----------|-----|
| Rodando no próprio PC | `http://localhost` |
| Servidor na rede local | `http://192.168.1.100` |
| Servidor com IP fixo | `http://SEU_IP` |

---

## 🗂️ Serviços e portas

| Serviço | Porta | Acesso |
|---------|-------|--------|
| **NetPulse (painel)** | `80` | `http://IP_DA_MAQUINA` |
| **API (dados brutos)** | `3000` | `http://IP_DA_MAQUINA:3000/api/topology` |

### Endpoints da API disponíveis

| Endpoint | Descrição |
|----------|-----------|
| `/api/topology` | Todos os dados (hosts + métricas + alertas) |
| `/api/nodes` | Apenas os hosts |
| `/api/metrics` | Métricas resumidas |
| `/api/alerts` | Alertas ativos do Zabbix |
| `/api/health` | Status da conexão com o Zabbix |
| `/api/stream` | Stream ao vivo (SSE) |

---

## 🔒 Acessar de outra máquina na rede

Se o painel está rodando em um servidor e você quer acessar de outro computador:

1. Certifique-se que o **firewall do servidor** permite a porta `80`:

   **Windows (PowerShell como Admin):**
   ```powershell
   New-NetFirewallRule -DisplayName "NetPulse" -Direction Inbound -Protocol TCP -LocalPort 80 -Action Allow
   ```

   **Linux (UFW):**
   ```bash
   sudo ufw allow 80/tcp
   ```

2. Acesse pelo IP do servidor a partir de qualquer máquina na mesma rede:
   ```
   http://192.168.1.XXX
   ```

---

## ✅ Verificar se está tudo funcionando

```powershell
# Ver status dos containers
docker compose ps

# Ver logs da API (deve mostrar hosts encontrados)
docker compose logs netpulse-api

# Testar a API direto no navegador ou curl
curl http://localhost:3000/api/health
```

Resposta esperada da API:
```json
{
  "ok": true,
  "zabbix": true,
  "updatedAt": "2026-03-18T14:00:00.000Z"
}
```

---

## 🔄 Comandos do dia a dia

```powershell
# Iniciar
docker compose up -d

# Parar
docker compose down

# Reiniciar
docker compose restart

# Ver logs
docker compose logs -f netpulse-api

# Atualizar após trocar arquivos
docker compose up -d --build
```
