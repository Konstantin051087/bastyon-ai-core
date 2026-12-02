FROM n8nio/n8n:1.76.1

USER root
WORKDIR /app

COPY signer/ ./signer/
RUN cd /app/signer && npm install --omit=dev

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER node
ENV N8N_PORT=5678
# Ограничиваем потребление памяти Node.js, чтобы укладываться в 512 МБ RAM
ENV NODE_OPTIONS="--max-old-space-size=320"

EXPOSE 5678

ENTRYPOINT ["/entrypoint.sh"]
