FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
RUN install -d -o node -g node -m 0750 /data
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
