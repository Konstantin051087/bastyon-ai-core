#!/bin/sh
set -e
        
echo "Starting Bastyon Signer Bridge..."
node /app/signer/index.js &
        
echo "Starting n8n..."
exec n8n start
