# Sin dependencias externas: solo Node y los ficheros del proyecto.
# Imagen base fijada por digest; Dependabot propone las nuevas.
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

ENV NODE_ENV=production \
    OBSERVE_HOST=0.0.0.0 \
    OBSERVE_PORT=4982 \
    OBSERVE_DATA_DIR=/data

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public

# Parches de Alpine publicados después de la imagen base (p. ej. OpenSSL):
# la imagen oficial de node va por detrás y Trivy los marca como corregibles.
# Sin npm, npx, yarn ni corepack: el servidor solo necesita node y así sus
# dependencias internas no entran en la imagen (ni en el escaneo de Trivy).
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 4982

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.OBSERVE_PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
