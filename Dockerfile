
FROM node:20-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm install --omit=dev

COPY requirements.txt ./

RUN python3 -m venv /opt/venv

ENV PATH="/opt/venv/bin:$PATH"

RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt

COPY . .

ENV NODE_ENV=production
ENV AUTH_DIR=/data/auth_info
ENV SENT_LOG_FILE=/data/sent_log.json
ENV PYTHONUNBUFFERED=1

EXPOSE 3000

CMD ["bash", "start.sh"]
