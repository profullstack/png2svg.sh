FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chmod=0755 deploy/docker-entrypoint.sh /usr/local/bin/png2svg-entrypoint
RUN install -d -o node -g node -m 0750 /data
EXPOSE 8080
ENTRYPOINT ["png2svg-entrypoint"]
CMD ["node", "src/server.js"]
