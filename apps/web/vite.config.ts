import { defineConfig } from "vite";
export default defineConfig({
  build: {
    rolldownOptions: {
      onLog(level, log, defaultHandler) {
        // This is a client-only SPA. Gravity UI also labels its React Server
        // Components boundaries, which have no effect on this browser build.
        if (
          log.code === "MODULE_LEVEL_DIRECTIVE" &&
          log.message.includes("use client") &&
          log.message.includes("@gravity-ui/uikit/")
        )
          return;
        defaultHandler(level, log);
      },
    },
  },
});
