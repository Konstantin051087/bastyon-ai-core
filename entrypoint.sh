#!/bin/sh
set -e

echo "========================================="
echo "Starting Bastyon Signer Bridge..."
echo "========================================="

# Логи signer в /tmp (доступен пользователю node, в отличие от /var/log)
node /app/signer/index.js > /tmp/signer.log 2>&1 &
SIGNER_PID=$!
echo "Signer Bridge PID: $SIGNER_PID"

# Даём 3 секунды на старт
sleep 3

if kill -0 "$SIGNER_PID" 2>/dev/null; then
    echo "✅ Signer Bridge is running"
    cat /tmp/signer.log
else
    echo "❌ Signer Bridge FAILED to start. Log:"
    cat /tmp/signer.log
    exit 1
fi

# Внутренний health-check (curl есть в образе n8n; fallback на node fetch)
if command -v curl >/dev/null 2>&1; then
    curl -s http://127.0.0.1:3000/health || echo "⚠️ Health check failed"
else
    node -e "fetch('http://127.0.0.1:3000/health').then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log('Health check failed:', e.message))" || true
fi
echo ""

echo "========================================="
echo "Starting n8n..."
echo "========================================="

exec n8n start
