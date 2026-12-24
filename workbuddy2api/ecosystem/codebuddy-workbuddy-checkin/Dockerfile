FROM node:22-slim

# Install dependencies for Chromium
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libpango-1.0-0 libcairo2 libasound2 libatspi2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# Install Playwright
WORKDIR /app
COPY package.json .
RUN npm install --production && npx playwright install chromium

# Copy scripts
COPY wb_checkin.js .
RUN mkdir -p /data

# Volume for cookies and logs
VOLUME /data

CMD ["node", "wb_checkin.js"]
