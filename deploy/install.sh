#!/usr/bin/env bash
set -euo pipefail
release="${1:?Provide release folder}"
case "$release" in /opt/han-sing/releases/*) ;; *) echo 'Unexpected release directory' >&2; exit 1;; esac
test -f "$release/server/index.mjs"
id han-sing >/dev/null 2>&1 || useradd --system --home-dir /var/lib/han-sing --shell /usr/sbin/nologin han-sing
mkdir -p /var/lib/han-sing
chown han-sing:han-sing /var/lib/han-sing
chmod 700 /var/lib/han-sing
if [ ! -x /opt/han-sing/venv/bin/python ]; then python3 -m venv /opt/han-sing/venv; fi
/opt/han-sing/venv/bin/pip -q install pycryptodome==3.23.0 mutagen==1.47.0
cd "$release"
PATH=/opt/node24/bin:$PATH ELECTRON_SKIP_BINARY_DOWNLOAD=1 /opt/node24/bin/npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ln -sfn "$release" /opt/han-sing/current.next
mv -Tf /opt/han-sing/current.next /opt/han-sing/current
cp "$release/deploy/han-sing.service" /etc/systemd/system/han-sing.service
install -m 0644 "$release/deploy/han-sing-mv.service" /etc/systemd/system/han-sing-mv.service
install -m 0644 "$release/deploy/han-sing-recording-cleanup.service" /etc/systemd/system/han-sing-recording-cleanup.service
install -m 0644 "$release/deploy/han-sing-recording-cleanup.timer" /etc/systemd/system/han-sing-recording-cleanup.timer
install -m 0644 "$release/deploy/han-sing-storage-cleanup.service" /etc/systemd/system/han-sing-storage-cleanup.service
install -m 0644 "$release/deploy/han-sing-storage-cleanup.timer" /etc/systemd/system/han-sing-storage-cleanup.timer
systemctl daemon-reload
systemctl enable han-sing.service han-sing-mv.service han-sing-recording-cleanup.timer han-sing-storage-cleanup.timer
systemctl start han-sing-recording-cleanup.timer han-sing-storage-cleanup.timer
systemctl restart han-sing.service
systemctl try-restart han-sing-uvr.service
systemctl restart han-sing-mv.service
for i in {1..15}; do
 if curl -fsS http://127.0.0.1:3220/api/health >/dev/null; then echo 'Han Sing service healthy'; exit 0; fi
 sleep 1
done
systemctl --no-pager status han-sing.service
exit 1
