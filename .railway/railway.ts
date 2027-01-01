import {
  bucket,
  defineRailway,
  postgres,
  preserve,
  project,
  ref,
  service,
} from "railway/iac";

export default defineRailway((ctx) => {
  if (ctx.projectId !== "4aca05eb-4793-4607-b6d1-fbfa4b0087b4")
    throw new Error("Wrong project");
  const branch =
    ctx.environmentId === "e48e3940-d2e1-4d5a-9b4e-5f07aebd9cab"
      ? "main"
      : ctx.environmentId === "416d1151-7baa-4709-80a1-83409cba630e"
        ? "prod"
        : null;
  if (!branch) throw new Error("Unknown CMS environment");
  const db = postgres("Postgres");
  db.networking = { tcpProxies: { "5432": {} } };
  db.variables = {
    DATABASE_PUBLIC_URL: {
      type: "literal",
      value:
        "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_TCP_PROXY_DOMAIN}}:${{RAILWAY_TCP_PROXY_PORT}}/${{PGDATABASE}}?sslmode=require",
    },
  };
  const files = bucket(branch === "prod" ? "production-files" : "files", {
    region: "iad",
  });
  const web = service("apps/web", {
    // The SDK drops checkSuites from shorthand sources without an explicit type.
    source: {
      type: "github",
      repo: "paulshorey/cms",
      branch,
      checkSuites: true,
    },
    env: {
      OWNER_PASSWORD: preserve(),
      SESSION_SECRET: preserve(),
      CMS_REGISTRATION: preserve(),
      CMS_SIGNUP_CODE: preserve(),
      TRUST_PROXY_HOPS: preserve(),
      TWILIO_ACCOUNT_SID: preserve(),
      TWILIO_AUTH_TOKEN: preserve(),
      TWILIO_API_KEY_SID: preserve(),
      TWILIO_API_KEY_SECRET: preserve(),
      TWILIO_FROM_NUMBER: preserve(),
      TWILIO_TO_NUMBER: preserve(),
      NODE_ENV: "production",
      DATABASE_URL: ref(db, "DATABASE_URL"),
      BUCKET: ref(files, "BUCKET"),
      ENDPOINT: ref(files, "ENDPOINT"),
      REGION: ref(files, "REGION"),
      ACCESS_KEY_ID: ref(files, "ACCESS_KEY_ID"),
      SECRET_ACCESS_KEY: ref(files, "SECRET_ACCESS_KEY"),
    },
    build: {
      builder: "RAILPACK",
      buildCommand: "pnpm --filter @cms/web build",
      watchPatterns: [
        "apps/web/**",
        "lib/**",
        "package.json",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
        "tsconfig.json",
        "turbo.json",
      ],
    },
    deploy: {
      preDeployCommand: ["pnpm db:migrate"],
      preDeployTimeoutSeconds: 300,
      startCommand: "pnpm start",
      healthcheckPath: "/api/health",
      healthcheckTimeout: 60,
      restartPolicyMaxRetries: 5,
    },
  });
  return project("CMS", { resources: [db, files, web] });
});
