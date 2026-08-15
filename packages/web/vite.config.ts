import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // Bind IPv4 explicitly. Vite otherwise listens on [::1] only, so a README that says
    // 127.0.0.1 would give a reader connection-refused while the server looks healthy.
    host: "127.0.0.1",
    // The API holds the graph connection; the UI is a pure client of it.
    proxy: { "/api": "http://127.0.0.1:3001" },
  },
});
