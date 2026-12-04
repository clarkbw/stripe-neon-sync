// resetDb() truncates; it must only ever run against the test branch's endpoint.
export function assertTestDatabase(url: string | undefined, endpointId: string | undefined): void {
  if (!endpointId) throw new Error("TEST_DB_ENDPOINT_ID is not set; refusing to truncate");
  if (!url || !new URL(url).hostname.includes(endpointId)) {
    throw new Error(`DATABASE_URL is not the test endpoint ${endpointId}; refusing to truncate`);
  }
}
