import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Servido pela engine em /editor/ (produção) e via proxy no dev (porta 5173 →
// engine 8787 para as rotas de API).
const rotasApi = ["/bots", "/definicao", "/blocos", "/fluxos", "/templates", "/automacoes", "/saude", "/catalogo-tools", "/logs"];

export default defineConfig({
  base: "/editor/",
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: Object.fromEntries(rotasApi.map((r) => [r, "http://localhost:8787"])),
  },
});
