FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY index.mjs ./
EXPOSE 7860
CMD ["node", "index.mjs"]
