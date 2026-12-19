FROM mcr.microsoft.com/playwright:v1.52.0-noble
WORKDIR /tests
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json *.ts ./
RUN npm run typecheck
