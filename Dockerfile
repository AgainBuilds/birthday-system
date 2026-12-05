
FROM node:20-bookworm-slim

WORKDIR /app

# Install Python and required system tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    python3-pip \
    bash \
    && rm -rf /var/lib/apt/lists/*

# Install Node dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Install Python dependencies in a virtual environment
COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHONUNBUFFERED=1
ENV NODE_ENV=production

# Copy application files
COPY . .

RUN chmod +x start.sh

EXPOSE 3000

CMD ["bash", "start.sh"]
