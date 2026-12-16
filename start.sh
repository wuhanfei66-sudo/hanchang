#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
export LC_ALL=C
domain=${1:-}
if [[ ! $domain =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z][a-zA-Z0-9-]{1,62}$ || ${#domain} -gt 253 || $# -ne 1 ]]; then
    echo '用法：bash start.sh sing.example.com   （只写实际域名，不加 https://、端口或路径）' >&2
    exit 2
fi
domain=${domain,,}
export HAN_DOMAIN="$domain"
if [[ -f SHA256-server.txt ]]; then
    sha256sum -c SHA256-server.txt
fi
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    echo '请先安装 Docker Engine 和 Docker Compose v2 插件。' >&2
    exit 3
fi
docker info >/dev/null
if [[ -e .env ]]; then
    if ! grep -Fxq "HAN_DOMAIN=$domain" .env; then
        echo '现有 .env 与指定域名不匹配。请先核对并修改其中的 HAN_DOMAIN，其他配置可保留。' >&2
        exit 4
    fi
else
    (umask 077; set -C; printf 'HAN_DOMAIN=%s\n' "$domain" > .env)
fi
compose=(docker compose -f compose.yaml)
"${compose[@]}" config --quiet
"${compose[@]}" build app
"${compose[@]}" run --rm --no-deps --entrypoint caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
"${compose[@]}" up -d --no-build --wait --wait-timeout 150 app caddy
"${compose[@]}" exec -T app node -e 'fetch("http://127.0.0.1:3220/api/health").then(r=>r.json()).then(r=>{if(!r.ok||!r.audio)process.exit(1);console.log("API + audio OK",r.version)}).catch(()=>process.exit(1))'
printf '本地服务已启动。歌房入口 https://%s/\n' "$domain"
if command -v curl >/dev/null; then
    for i in {1..8}; do
        if curl --noproxy '*' --resolve "$domain:443:127.0.0.1" -fsS --max-time 5 "https://$domain/api/health" 2>/dev/null | grep -q '"ok":true'; then
            echo '本机 HTTPS 证书、反向代理与健康检查通过。请再从外网打开歌房。'
            exit 0
        fi
        sleep 3
    done
fi
echo '尚未确认 HTTPS。请检查域名 A 记录、公网 TCP 80/443 和 docker compose logs --tail=80 caddy。' >&2
exit 5
