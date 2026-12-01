import { defineConfig } from "@mybase-dev/sdk/config";

export default defineConfig({
  project: "{{PROJECT}}",
  hosting: {
    sites: { "{{APP_NAME}}": { port: 3000, healthPath: "/" } },
  },
});
