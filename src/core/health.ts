/**
 * Post-deploy verification: a deployment is only reported healthy after the public URL
 * actually answers. Free-tier hosts cold-start, so we retry with a delay.
 */
export interface HealthResult {
  url: string;
  healthy: boolean;
  status?: number;
  attempts: number;
  detail: string;
}

export async function verifyHttp(
  url: string,
  options: { attempts?: number; delayMs?: number; timeoutMs?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}
): Promise<HealthResult> {
  const attempts = options.attempts ?? 6;
  const delayMs = options.delayMs ?? 10_000;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastDetail = "no response";
  let lastStatus: number | undefined;

  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(url)) {
    return { url, healthy: false, attempts: 0, detail: "Refusing to probe a non-HTTPS URL." };
  }

  for (let i = 1; i <= attempts; i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
    try {
      const response = await doFetch(url, { method: "GET", redirect: "follow", signal: controller.signal });
      lastStatus = response.status;
      // Any non-5xx answer proves the service is up (a 401/404 on "/" is a running API).
      if (response.status < 500) {
        return { url, healthy: true, status: response.status, attempts: i, detail: `HTTP ${response.status}` };
      }
      lastDetail = `HTTP ${response.status}`;
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
    }
    if (i < attempts) {
      await sleep(delayMs);
    }
  }
  return { url, healthy: false, status: lastStatus, attempts, detail: lastDetail };
}
