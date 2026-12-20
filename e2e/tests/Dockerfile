# Playwright v1.66.1-noble, matching @playwright/test in the lockfile.
FROM mcr.microsoft.com/playwright@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
WORKDIR /tests
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json *.ts ./
RUN npm run typecheck
