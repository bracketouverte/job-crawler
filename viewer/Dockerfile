FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json ./
RUN npm install

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-alpine AS runtime
WORKDIR /app
RUN apk add --no-cache python3 py3-pip py3-requests py3-yaml && \
    pip install --no-cache-dir --break-system-packages "json-repair>=0.30,<1"
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY public ./public
RUN mkdir -p /app/state

ENV PORT=3000
EXPOSE 3000

CMD ["node", "dist/server.js"]
