FROM node:22-alpine
WORKDIR /app
COPY oidc.mjs anilist.mjs server.mjs ./
EXPOSE 4000
CMD ["node", "server.mjs"]
