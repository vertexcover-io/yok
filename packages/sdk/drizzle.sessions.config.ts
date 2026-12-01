import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/sessions-schema.ts",
  out: "./src/sessions-migrations",
});
