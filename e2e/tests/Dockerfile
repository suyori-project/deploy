FROM mcr.microsoft.com/playwright:v1.52.0-noble
WORKDIR /tests
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY playwright.config.ts phase1.spec.ts phase2.spec.ts ./
