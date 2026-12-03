FROM node:22-slim

ENV NODE_ENV=production \
    AUTH_DIR=/app/auth \
    PORT=4000

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js ./

# Carpeta de sesión (se monta como volumen). Propiedad del usuario sin privilegios.
RUN mkdir -p /app/auth && chown -R node:node /app/auth
USER node

EXPOSE 4000
VOLUME ["/app/auth"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--max-old-space-size=400", "index.js"]
