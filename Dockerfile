FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=optional --no-audit --no-fund
COPY . .
RUN npm link
ENV PRIMETIME_HOME=/data \
    PRIMETIME_HOST=0.0.0.0 \
    PRIMETIME_NO_BROWSER=1 \
    PRIMETIME_NO_OPEN=1
VOLUME /data
EXPOSE 4100
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["primetime", "start", "--no-browser", "--no-open"]
