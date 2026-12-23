FROM node:24-bookworm-slim
COPY gateway.mjs /gateway.mjs
USER node
CMD ["node", "/gateway.mjs"]
