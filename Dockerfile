FROM node:20-slim

# openssl: required by Prisma's query engine at runtime.
RUN apt-get update -y && apt-get install -y \
  openssl \
  ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# copy package files
COPY package*.json ./
COPY prisma ./prisma

# install deps
# onnxruntime-node (the CLIP model runtime for portfolio search) tries to
# download its CUDA/GPU binaries on Linux x64, and that download 404s. Fargate
# has no GPU; the CPU binaries ship inside the package, so skip the GPU ones.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci

# copy source
COPY . .

RUN npx prisma generate && npm run build

EXPOSE 3003

# No migrate step: beauta-api owns the schema and every migration. Bookings go
# through its HTTP API so a phone booking obeys the same conflict checks and
# confirmation emails as any other. The scheduled jobs moved here from Lambda
# (src/jobs) write the tables they always wrote: reminders, completion,
# loyalty, commission, sms_usage and export_job.
CMD ["node", "dist/server.js"]
