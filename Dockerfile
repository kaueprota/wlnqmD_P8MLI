# Engine Lyra — imagem de desenvolvimento (roda TS direto via tsx).
FROM node:20-alpine

WORKDIR /app

# Instala dependências primeiro (cache de camada)
COPY package.json ./
RUN npm install

# Código
COPY . .

EXPOSE 8787

# Dev: hot-reload. Em produção, trocar por `npm start`.
CMD ["npm", "run", "dev"]
