FROM n8nio/n8n:latest
        
USER root
WORKDIR /app
        
COPY signer/ ./signer/
RUN cd /app/signer && npm install --omit=dev
        
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
       
USER node
ENV N8N_PORT=5678
EXPOSE 5678
       
ENTRYPOINT ["/entrypoint.sh"]
