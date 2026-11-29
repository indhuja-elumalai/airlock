import { defineConfig } from "vite";

// Two pages: the landing page (/) and the console (/app.html).
export default defineConfig({
  build: {
    rollupOptions: {
      input: { main: "index.html", app: "app.html", trap: "trap.html" },
    },
  },
});
