// Tests create and drop databases. Accept one explicit loopback destination
// without query parameters (pg can otherwise override the URL host or db).
export function validateTestUrl(raw: string): URL {
  const message =
    "Tests require a loopback PostgreSQL URL with no query parameters or fragment.";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(message);
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.search ||
    url.hash ||
    !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname)
  )
    throw new Error(message);
  return url;
}

export function testAdminUrl() {
  return validateTestUrl(
    process.env.CMS_TEST_ADMIN_URL ?? "postgresql://127.0.0.1/postgres",
  );
}

// Use only the validated target. An inherited PGSERVICE or PGHOSTADDR
// must not redirect the restore drill outside this test server.
export function pgEnv(url: URL): NodeJS.ProcessEnv {
  validateTestUrl(url.href);
  return {
    PATH: process.env.PATH,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGDATABASE: url.pathname.slice(1),
    PGUSER: url.username
      ? decodeURIComponent(url.username)
      : process.env.PGUSER,
    PGPASSWORD: url.password
      ? decodeURIComponent(url.password)
      : process.env.PGPASSWORD,
  };
}
