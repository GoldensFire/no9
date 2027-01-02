// Выкладка Discord-бота sigame-ping-bot и ByeDPI (ciadpi) на VPS FirstByte Москва.
//
// Делает всё идемпотентно:
//   1. создаёт изолированного пользователя sigame-bot и каталоги (/srv, /var/lib, /etc);
//   2. ставит /usr/local/bin/ciadpi (ByeDPI v0.17.3);
//   3. синхронизирует общий секрет DISCORD_BOT_API_SECRET между /etc/sigame-ping-bot/env
//      и /etc/firepacks/env (сохраняя существующий DISCORD_BOT_TOKEN);
//   4. заливает services/sigame-ping-bot в /srv/sigame-ping-bot и ставит зависимости;
//   5. ставит и перезапускает systemd-юниты sigame-byedpi.service и sigame-ping-bot.service;
//   6. проверяет /status и живой тест прокси test-proxy через Control API 127.0.0.1:3099.
//
// Опционально: --token=<DISCORD_BOT_TOKEN> чтобы сразу прописать токен бота в /etc/sigame-ping-bot/env.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const botDir = path.join(root, 'services', 'sigame-ping-bot');
const SSH_HOST = process.env.VPS_SSH_HOST || 'firepacks-vps';
const BYEDPI_URL = 'https://github.com/hufrea/byedpi/releases/download/v0.17.3/byedpi-17.3-x86_64.tar.gz';

const tokenArg = process.argv.find(a => a.startsWith('--token='));
const botToken = tokenArg ? tokenArg.slice('--token='.length).trim() : '';

function runLocal(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
	if (res.status !== 0) {
		throw new Error(`Команда завершилась с кодом ${res.status}: ${cmd} ${args.join(' ')}`);
	}
}

function main() {
	console.log('\n───── 1. Локальный прогон автотестов бота ─────');
	runLocal(process.execPath, [
		'--no-warnings',
		'--test',
		path.join(botDir, 'test', 'acceptance.test.js'),
		path.join(botDir, 'test', 'backup.test.js'),
	]);

	console.log('\n───── 2. Упаковка services/sigame-ping-bot ─────');
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const tmpArchive = path.join(os.tmpdir(), `sigame-ping-bot-${stamp}.tar.gz`);
	const remoteTar = `/tmp/sigame-ping-bot-${stamp}.tar.gz`;

	try {
		runLocal('tar', ['-czf', tmpArchive, 'package.json', 'config.default.json', 'src', 'test'], { cwd: botDir });
		runLocal('scp', [tmpArchive, `${SSH_HOST}:${remoteTar}`]);
	} finally {
		fs.rmSync(tmpArchive, { force: true });
	}

	console.log('\n───── 3. Установка на VPS (sigame-bot, ByeDPI, systemd) ─────');
	const remoteScript = `
set -e

if ! id -u sigame-bot >/dev/null 2>&1; then
  sudo useradd --system --home-dir /var/lib/sigame-ping-bot --shell /usr/sbin/nologin sigame-bot
fi

sudo mkdir -p /srv/sigame-ping-bot /var/lib/sigame-ping-bot /etc/sigame-ping-bot
sudo chown sigame-bot:sigame-bot /var/lib/sigame-ping-bot
sudo chmod 750 /var/lib/sigame-ping-bot /etc/sigame-ping-bot

if [ ! -x /usr/local/bin/ciadpi ]; then
  TMPD=$(mktemp -d)
  curl -sSL -m 30 -o "$TMPD/byedpi.tar.gz" "${BYEDPI_URL}"
  tar -xzf "$TMPD/byedpi.tar.gz" -C "$TMPD"
  sudo install -m 755 "$TMPD/ciadpi-x86_64" /usr/local/bin/ciadpi
  rm -rf "$TMPD"
fi

sudo tar -xzf "${remoteTar}" -C /srv/sigame-ping-bot
rm -f "${remoteTar}"
sudo chown -R sigame-bot:sigame-bot /srv/sigame-ping-bot

# Генерируем общий секрет Control API, если его ещё нет
ENV_FILE=/etc/sigame-ping-bot/env
if ! sudo test -f "$ENV_FILE"; then
  SECRET=$(openssl rand -hex 24)
  sudo tee "$ENV_FILE" >/dev/null <<EOF
DISCORD_BOT_TOKEN=
DISCORD_PROXY_URL=socks5h://127.0.0.1:1080
BOT_DATA_DIR=/var/lib/sigame-ping-bot
CONTROL_API_HOST=127.0.0.1
CONTROL_API_PORT=3099
DISCORD_BOT_API_SECRET=$SECRET
EOF
  sudo chown root:sigame-bot "$ENV_FILE"
  sudo chmod 640 "$ENV_FILE"
fi

SECRET=$(sudo grep '^DISCORD_BOT_API_SECRET=' "$ENV_FILE" | cut -d= -f2-)
if [ -z "$SECRET" ]; then
  SECRET=$(openssl rand -hex 24)
  echo "DISCORD_BOT_API_SECRET=$SECRET" | sudo tee -a "$ENV_FILE" >/dev/null
fi

# Прописываем секрет в /etc/firepacks/env для вкладки /admin -> Discord-бот
FP_ENV=/etc/firepacks/env
if sudo test -f "$FP_ENV"; then
  if ! sudo grep -q '^DISCORD_BOT_API_URL=' "$FP_ENV"; then
    echo "DISCORD_BOT_API_URL=http://127.0.0.1:3099" | sudo tee -a "$FP_ENV" >/dev/null
  fi
  if sudo grep -q '^DISCORD_BOT_API_SECRET=' "$FP_ENV"; then
    sudo sed -i "s|^DISCORD_BOT_API_SECRET=.*|DISCORD_BOT_API_SECRET=$SECRET|" "$FP_ENV"
  else
    echo "DISCORD_BOT_API_SECRET=$SECRET" | sudo tee -a "$FP_ENV" >/dev/null
  fi
fi

# Зависимости бота (внутри /srv/sigame-ping-bot, без смешивания с сайтом)
cd /srv/sigame-ping-bot
sudo -u sigame-bot npm install --omit=dev --no-audit --no-fund --cache /tmp/npm-sigame-bot-cache
sudo rm -rf /tmp/npm-sigame-bot-cache

# Юнит 1: ByeDPI (ciadpi SOCKS5 на 127.0.0.1:1080 с проверенными на DataPro флагами --oob 1+s)
sudo tee /etc/systemd/system/sigame-byedpi.service >/dev/null <<'EOF'
[Unit]
Description=ByeDPI (ciadpi) local SOCKS5 proxy for SIGame Discord Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sigame-bot
Group=sigame-bot
ExecStart=/usr/local/bin/ciadpi -i 127.0.0.1 -p 1080 --oob 1+s --auto=torst --disoob 1+s
Restart=always
RestartSec=3
MemoryMax=32M
CPUQuota=10%
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

# Юнит 2: Discord-бот SIGame
sudo tee /etc/systemd/system/sigame-ping-bot.service >/dev/null <<'EOF'
[Unit]
Description=SIGame Discord Ping & Invite Control Bot
After=network-online.target sigame-byedpi.service
Wants=sigame-byedpi.service

[Service]
Type=simple
User=sigame-bot
Group=sigame-bot
WorkingDirectory=/srv/sigame-ping-bot
EnvironmentFile=/etc/sigame-ping-bot/env
ExecStart=/usr/bin/node --no-warnings --max-old-space-size=160 /srv/sigame-ping-bot/src/index.js
Restart=always
RestartSec=5
MemoryHigh=224M
MemoryMax=288M
CPUQuota=15%
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/sigame-ping-bot
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable sigame-byedpi.service sigame-ping-bot.service
sudo systemctl restart sigame-byedpi.service
sleep 0.5
sudo systemctl restart sigame-ping-bot.service

echo "=== waiting for Control API (127.0.0.1:3099) ==="
for i in $(seq 1 15); do
  if curl -sS -m 2 -H "X-Bot-Secret: $SECRET" http://127.0.0.1:3099/status >/dev/null 2>&1; then
    break
  fi
  sleep 0.6
done

echo "=== systemd status ==="
systemctl is-active sigame-byedpi.service sigame-ping-bot.service

echo "=== Control API /status ==="
curl -sS -m 5 -H "X-Bot-Secret: $SECRET" http://127.0.0.1:3099/status
echo ""

echo "=== Live test-proxy (REST + WS OP 10 Hello через undici + socks + ciadpi) ==="
curl -sS -m 20 -X POST -H "X-Bot-Secret: $SECRET" -H "Content-Type: application/json" -d '{"action":"test-proxy"}' http://127.0.0.1:3099/action
echo ""

echo "=== Cleanup /tmp/byedpi-test ==="
rm -rf /tmp/byedpi-test
`;

	const sshRes = spawnSync('ssh', [SSH_HOST, 'bash -s'], {
		input: remoteScript,
		stdio: ['pipe', 'inherit', 'inherit'],
	});
	if (sshRes.status !== 0) {
		throw new Error(`SSH установка завершилась с кодом ${sshRes.status}`);
	}

	if (botToken) {
		console.log('\n───── 4. Запись токена бота и перезапуск ─────');
		const b64 = Buffer.from(botToken, 'utf8').toString('base64');
		const tokenScript = `
set -e
TOKEN=$(printf '%s' '${b64}' | base64 -d)
if sudo grep -q '^DISCORD_BOT_TOKEN=' /etc/sigame-ping-bot/env; then
  sudo sed -i "s|^DISCORD_BOT_TOKEN=.*|DISCORD_BOT_TOKEN=$TOKEN|" /etc/sigame-ping-bot/env
else
  printf 'DISCORD_BOT_TOKEN=%s\\n' "$TOKEN" | sudo tee -a /etc/sigame-ping-bot/env >/dev/null
fi
sudo systemctl restart sigame-ping-bot.service
sleep 3
SECRET=$(sudo grep '^DISCORD_BOT_API_SECRET=' /etc/sigame-ping-bot/env | cut -d= -f2-)
curl -sS -m 5 -H "X-Bot-Secret: $SECRET" http://127.0.0.1:3099/status
echo ""
`;
		const setTokenRes = spawnSync('ssh', [SSH_HOST, 'bash -s'], {
			input: tokenScript,
			stdio: ['pipe', 'inherit', 'inherit'],
		});
		if (setTokenRes.status !== 0) {
			throw new Error(`Не удалось сохранить токен бота (код ${setTokenRes.status})`);
		}
	}

	console.log('\nГотово.');
}

main();
